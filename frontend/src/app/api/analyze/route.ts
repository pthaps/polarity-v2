import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/readJsonBody";
import { jsonError, logRouteError } from "@/lib/apiErrors";
import { AGENTS } from "@/lib/agents";
import { supabase } from "@/lib/supabase";
import { getCacheKey, getCached, setCached } from "@/lib/analysisCache";
import { generateGeminiText } from "@/lib/gemini";
import { checkRateLimit, LIMITS } from "@/lib/rateLimit";
import {
  blendReliabilityAndHorizontal,
  findOutletByUrl,
  horizontalToBiasCategory,
  type AdFontesRow,
} from "@/lib/adFontesCsv";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY = 3500;
/** Whole check must finish inside this budget (maxDuration is 60s; leave room to respond). */
const PIPELINE_BUDGET_MS = 50_000;
const AGENT_UNAVAILABLE = "Analysis temporarily unavailable — please try again.";

// Input limits (fetch-news already caps article text at 50,000 chars)
const MAX_INPUT = { url: 2048, title: 1000, description: 2000, body: 50_000 };

// Cap Tavily spend per check: at most this many claims get a live search
const MAX_TAVILY_CLAIMS = 5;
const TAVILY_TIMEOUT_MS = 8000;

async function searchTavily(query: string, deadline: number): Promise<Array<{ title: string; url: string; content: string }>> {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return [];
  try {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
      body: JSON.stringify({ api_key: key, query, max_results: 2, search_depth: "basic" }),
      signal: AbortSignal.timeout(Math.max(1000, Math.min(TAVILY_TIMEOUT_MS, deadline - Date.now()))),
    });
    if (!res.ok) {
      console.error("[Tavily] HTTP error", res.status, await res.text());
      return [];
    }
    const data = await res.json();
    console.log("[Tavily] query:", query, "| results:", data.results?.length ?? 0);
    return data.results ?? [];
  } catch (e) {
    console.error("[Tavily] fetch error", e);
    return [];
  }
}

async function enrichWithTavilySources(text: string, deadline: number): Promise<string> {
  if (!process.env.TAVILY_API_KEY) return text;
  const parts = text.split(/(?=^CLAIM:)/im);
  let searched = 0;
  const enriched = await Promise.all(
    parts.map(async (part) => {
      if (!/^CLAIM:/im.test(part)) return part;
      const claimMatch = part.match(/^CLAIM:\s*(.+?)(?=\nVERDICT:|$)/im);
      if (!claimMatch) return part;
      if (searched >= MAX_TAVILY_CLAIMS) return part;
      searched++;
      const claim = claimMatch[1].trim();

      // One search per claim (not one per suggested source): lead with the first source the AI named
      const firstSource = part.match(/^SOURCE:\s*([^|]+)/im)?.[1]?.trim();
      const query = firstSource ? `${firstSource} ${claim}` : claim;
      const allResults = await searchTavily(query, deadline);

      // Deduplicate by URL
      const seen = new Set<string>();
      const results = allResults.filter((r) => {
        if (seen.has(r.url)) return false;
        seen.add(r.url);
        return true;
      }).slice(0, 2);

      if (!results.length) return part;
      const stripped = part.replace(/^SOURCE:.*$/gim, "").replace(/\n{3,}/g, "\n\n").trimEnd();
      const sourceLines = results.map((r) => {
        const snippet = (r.content ?? "").slice(0, 150).replace(/\n/g, " ").trim();
        return `SOURCE: ${r.title} | ${r.url} | ${snippet}`;
      }).join("\n");
      return `${stripped}\n${sourceLines}`;
    })
  );
  return enriched.join("");
}

function buildAgentPrompt(
  agentIndex: number,
  news: { title: string; description: string; body: string }
) {
  const agent = AGENTS[agentIndex];
  return `${agent.systemPrompt}

[Title] ${news.title}
[Description] ${news.description}

[Article]
${news.body.slice(0, MAX_BODY)}`;
}

function parseSummaryAndScore(rawText: string): {
  text: string;
  summary: string;
  score: number | null;
  keywords: string[];
} {
  let text = rawText.trim();
  const summaryMatch = text.match(/\nSUMMARY:\s*(.+?)(?=\n|$)/i);
  const scoreMatch = text.match(/\nSCORE:\s*(\d+(?:\.\d+)?)\s*(?:\/10)?(?=\n|$)/i);
  const keywordsMatch = text.match(/\nKEYWORDS:\s*(.+?)(?=\n|$)/i);
  const summary = summaryMatch ? summaryMatch[1].trim() : "";
  const score = scoreMatch ? Math.min(10, Math.max(1, parseFloat(scoreMatch[1]))) : null;
  const keywords = keywordsMatch ? keywordsMatch[1].split(",").map((k) => k.trim()).filter(Boolean) : [];
  if (summaryMatch) text = text.replace(/\nSUMMARY:\s*.+?(?=\n|$)/i, "").trim();
  if (scoreMatch) text = text.replace(/\nSCORE:\s*\d+(?:\.\d+)?\s*(?:\/10)?(?=\n|$)/i, "").trim();
  if (keywordsMatch) text = text.replace(/\nKEYWORDS:\s*.+?(?=\n|$)/i, "").trim();
  return { text, summary, score, keywords };
}

function parseHorizontalEstimate(text: string): number | null {
  const m = text.match(/HORIZONTAL_ESTIMATE:\s*(-?\d+)/i);
  if (!m) return null;
  return Math.min(42, Math.max(-42, parseInt(m[1], 10)));
}

async function runAgentWithRetry(index: number, news: { title: string; description: string; body: string }, deadline: number) {
  const agent = AGENTS[index];
  const prompt = buildAgentPrompt(index, news);

  // generateGeminiText already retries rate-limit/overload errors; don't stack another retry loop here.
  let raw: string;
  try {
    raw = await generateGeminiText(prompt, { deadline });
  } catch (e) {
    console.error(`[analyze] agent ${agent.id} failed`, e instanceof Error ? e.message : e);
    raw = AGENT_UNAVAILABLE;
  }

  const { text, summary, score, keywords } = parseSummaryAndScore(raw);
  return {
    agentId: agent.id,
    name: agent.name,
    shortName: agent.shortName,
    color: agent.color,
    text,
    summary: summary || text.slice(0, 200),
    score,
    keywords,
  };
}

export async function POST(request: NextRequest) {
  try {
    const limited = checkRateLimit(request, LIMITS.analyze);
    if (limited) return limited;

    const parsed = await readJsonBody<{
      url: string;
      title: string;
      description: string;
      body: string;
    }>(request, { maxChars: 200_000 });
    if (!parsed.ok) return parsed.response;
    const { url, title, description, body: newsBody } = parsed.data;

    for (const [name, value] of Object.entries({ url, title, description, body: newsBody })) {
      if (value !== undefined && value !== null && typeof value !== "string") {
        return jsonError(`${name} must be a string`, 400, { code: "BAD_REQUEST" });
      }
    }
    if (!newsBody?.trim()) {
      return jsonError("Article body is required", 400, { code: "BAD_REQUEST" });
    }
    if (
      newsBody.length > MAX_INPUT.body ||
      (url?.length ?? 0) > MAX_INPUT.url ||
      (title?.length ?? 0) > MAX_INPUT.title ||
      (description?.length ?? 0) > MAX_INPUT.description
    ) {
      return jsonError("Article is too long. Paste a shorter excerpt (up to 50,000 characters).", 413, {
        code: "PAYLOAD_TOO_LARGE",
      });
    }
    if (!process.env.GEMINI_API_KEY) {
      return jsonError("GEMINI_API_KEY is not set", 500, { code: "NO_GEMINI_KEY" });
    }

    const articleUrl = (url && url.trim()) || "paste://article";
    const outletRow: AdFontesRow | null = findOutletByUrl(articleUrl);
    const news = { url: articleUrl, title: title || "", description: description || "", body: newsBody };

    // Check cache before running pipeline
    const cacheKey = await getCacheKey(articleUrl + newsBody.slice(0, 100));
    const cachedResult = getCached(cacheKey);
    if (cachedResult) {
      return NextResponse.json(cachedResult);
    }

    const pipelineT0 = Date.now();
    const deadline = pipelineT0 + PIPELINE_BUDGET_MS;
    // Agents get most of the budget, but must leave time for the synthesis + Tavily stage.
    const agentsDeadline = pipelineT0 + Math.round(PIPELINE_BUDGET_MS * 0.65);
    // Run all agents in parallel (no stagger)
    const agentResults = await Promise.all(
      AGENTS.map((_, i) => runAgentWithRetry(i, news, agentsDeadline))
    );
    const parallelAgentsMs = Date.now() - pipelineT0;

    // Build final synthesis prompt (uses only summaries/scores — not SOURCE lines)
    const baselineNote = outletRow
      ? `Ad Fontes baseline: "${outletRow.newsSource}" — reliability ${outletRow.verticalRank}/64, bias ${outletRow.horizontalRank} (negative=left, positive=right).`
      : "No outlet baseline — infer from article only.";

    const finalPrompt = `You are a news credibility summarizer.

${baselineNote}

Three analyst findings:
${agentResults.map((r) => `- ${r.name}: ${r.summary} | Score: ${r.score ?? "—"}/10`).join("\n")}

Output EXACTLY (no extra text):
CREDIBILITY_SCORE: (0-100)
HORIZONTAL_ESTIMATE: (-42 to +42)
BIAS_CONFIDENCE: (0-100)
POLITICAL_NEUTRALITY: (0-100; score how free from partisan framing this article is — 100=perfectly centered, low=strong political lean)
LANGUAGE_NEUTRALITY: (0-100; score how neutral the actual word choices are — 100=clinical/neutral language, low=loaded/emotional/manipulative wording detected)
COVERAGE_BALANCE: (0-100; score whether multiple perspectives are represented fairly — 100=balanced coverage of all sides, low=one-sided or missing key viewpoints)
FINAL_SUMMARY: (2-3 sentences)`;

    // Run Tavily enrichment and final synthesis in parallel
    const fcIndex = agentResults.findIndex((r) => r.agentId === "factchecker");
    const synthT0 = Date.now();
    const [finalText] = await Promise.all([
      generateGeminiText(finalPrompt, { deadline }).catch(() => ""),
      fcIndex !== -1
        ? enrichWithTavilySources(agentResults[fcIndex].text, deadline).then((t) => { agentResults[fcIndex].text = t; })
        : Promise.resolve(),
    ]);
    const synthesisAndTavilyMs = Date.now() - synthT0;
    const totalPipelineMs = Date.now() - pipelineT0;

    let finalSummary = "";
    let aiCredibility: number | null = null;
    let aiHorizontal: number | null = null;
    let biasConfidence: number | null = null;
    let politicalNeutrality: number | null = null;
    let languageNeutrality: number | null = null;
    let coverageBalance: number | null = null;

    try {
      const credMatch = finalText.match(/CREDIBILITY_SCORE:\s*(\d+)/i);
      const confMatch = finalText.match(/BIAS_CONFIDENCE:\s*(\d+)/i);
      const polMatch = finalText.match(/POLITICAL_NEUTRALITY:\s*(\d+)/i);
      const langMatch = finalText.match(/LANGUAGE_NEUTRALITY:\s*(\d+)/i);
      const covMatch = finalText.match(/COVERAGE_BALANCE:\s*(\d+)/i);
      const summaryMatch = finalText.match(/FINAL_SUMMARY:\s*([\s\S]+?)(?=\n\n|$)/i);
      if (credMatch) aiCredibility = Math.min(100, Math.max(0, parseInt(credMatch[1], 10)));
      const hEst = parseHorizontalEstimate(finalText);
      if (hEst !== null) aiHorizontal = hEst;
      if (confMatch) biasConfidence = Math.min(100, Math.max(0, parseInt(confMatch[1], 10)));
      if (polMatch) politicalNeutrality = Math.min(100, Math.max(0, parseInt(polMatch[1], 10)));
      if (langMatch) languageNeutrality = Math.min(100, Math.max(0, parseInt(langMatch[1], 10)));
      if (covMatch) coverageBalance = Math.min(100, Math.max(0, parseInt(covMatch[1], 10)));
      finalSummary = summaryMatch ? summaryMatch[1].trim() : finalText.slice(0, 600);
    } catch {
      finalSummary = agentResults.map((r) => `${r.name}: ${r.summary}`).join(". ");
    }

    const blended = blendReliabilityAndHorizontal(outletRow, aiCredibility ?? 50, aiHorizontal ?? 0);
    const biasCategory = horizontalToBiasCategory(blended.horizontal);

    let persistedAnalysis = false;
    if (supabase) {
      const { error: insertErr } = await supabase
        .from("analyses")
        .insert({ url: news.url, title: news.title, replies: agentResults });
      if (insertErr) {
        console.error("[analyze] Supabase analyses insert failed", insertErr);
      } else {
        persistedAnalysis = true;
      }
    }
    
    const result = {
      url: news.url,
      title: news.title,
      replies: agentResults,
      persistedAnalysis,
      pipelineTimingMs: {
        parallelAgentsMs,
        synthesisAndTavilyMs,
        totalMs: totalPipelineMs,
      },
      finalSummary,
      credibilityScore: blended.reliability,
      horizontalRank: blended.horizontal,
      biasCategory,
      biasPosition: biasCategory,
      biasConfidence: biasConfidence ?? 50,
      politicalNeutrality: politicalNeutrality ?? null,
      languageNeutrality: languageNeutrality ?? null,
      coverageBalance: coverageBalance ?? null,
      outletBaseline: outletRow
        ? { name: outletRow.newsSource, verticalRank: outletRow.verticalRank, horizontalRank: outletRow.horizontalRank }
        : null,
    };
    // Never cache a degraded result, or one bad Gemini moment sticks for an hour.
    if (!agentResults.some((r) => r.text.startsWith(AGENT_UNAVAILABLE))) {
      setCached(cacheKey, result);
    }
    return NextResponse.json(result);

  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    logRouteError("analyze", e);
    return jsonError(`Analysis failed: ${message}`, 500, { code: "ANALYZE_ERROR" });
  }
}