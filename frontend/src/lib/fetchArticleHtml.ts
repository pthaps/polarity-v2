import * as cheerio from "cheerio";
import { Agent, fetch as undiciFetch } from "undici";
import { assertSafeUrlSyntax, safeLookup, UnsafeUrlError } from "@/lib/urlSafety";

const MAX_HTML_BYTES = 3 * 1024 * 1024; // 3 MB is far more than any article page needs
const MAX_REDIRECTS = 4;
const FETCH_TIMEOUT_MS = 15000;

const ALLOWED_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "text/plain"];

/**
 * All outbound article requests go through this agent so every connection is DNS-checked
 * against private/internal address ranges at connect time (SSRF protection).
 */
const safeAgent = new Agent({
  connect: { lookup: safeLookup, timeout: 8000 },
});

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
};

type SafeResponse = Awaited<ReturnType<typeof undiciFetch>>;

/** Fetch a user-supplied URL, re-validating every redirect hop. */
async function safeFetch(startUrl: string): Promise<SafeResponse> {
  let current = assertSafeUrlSyntax(startUrl);
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await undiciFetch(current.toString(), {
      headers: BROWSER_HEADERS,
      redirect: "manual",
      signal: deadline,
      dispatcher: safeAgent,
    });

    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      const next = new URL(res.headers.get("location") as string, current);
      await res.body?.cancel();
      current = assertSafeUrlSyntax(next.toString());
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects");
}

/** Read a response body as text, aborting if it grows past `maxBytes`. */
async function readCappedText(res: SafeResponse, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    throw new Error("Page is too large to analyze");
  }
  if (!res.body) return "";

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw new Error("Page is too large to analyze");
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

export async function extractArticleFromUrl(url: string): Promise<{
  url: string;
  title: string;
  description: string;
  body: string;
}> {
  // Throws UnsafeUrlError for non-http(s), credentials, odd ports, internal hostnames, private IP literals.
  assertSafeUrlSyntax(url);

  const res = await safeFetch(url);

  if (!res.ok) {
    await res.body?.cancel();
    // Fallback: try Tavily extract for paywalled/bot-blocked sites
    const tavilyKey = process.env.TAVILY_API_KEY;
    if (tavilyKey && (res.status === 403 || res.status === 401 || res.status === 429)) {
      const tavilyRes = await fetch("https://api.tavily.com/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tavilyKey}` },
        body: JSON.stringify({ urls: [url] }),
        signal: AbortSignal.timeout(15000),
      }).catch(() => null);
      if (tavilyRes?.ok) {
        const tavilyData = await tavilyRes.json();
        const extracted = tavilyData.results?.[0];
        if (extracted?.raw_content) {
          return {
            url,
            title: (extracted.title ?? "").trim().slice(0, 500),
            description: "",
            body: extracted.raw_content.trim().slice(0, 50000),
          };
        }
      }
    }
    throw new Error(`Failed to fetch page (${res.status})`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType && !ALLOWED_CONTENT_TYPES.some((t) => contentType.includes(t))) {
    await res.body?.cancel();
    throw new UnsafeUrlError("That link is not a web page we can read");
  }

  const html = await readCappedText(res, MAX_HTML_BYTES);
  const $ = cheerio.load(html);

  $("script, style, nav, footer, iframe, noscript").remove();
  const title =
    $("meta[property='og:title']").attr("content") || $("title").text() || "";
  const description =
    $("meta[property='og:description']").attr("content") ||
    $("meta[name='description']").attr("content") ||
    "";

  const main =
    $("article").first().length > 0
      ? $("article").first()
      : $("main").first().length > 0
        ? $("main").first()
        : $("body");

  const text = main
    .find("p, h1, h2, h3, li")
    .map((_, el) => $(el).text().trim())
    .get()
    .filter(Boolean)
    .join("\n\n");

  const body = text.slice(0, 50000) || $("body").text().slice(0, 50000);

  return {
    url,
    title: title.trim().slice(0, 500),
    description: description.trim().slice(0, 1000),
    body: body.trim().slice(0, 50000),
  };
}
