import { NextRequest, NextResponse } from "next/server";
import { extractArticleFromUrl } from "@/lib/fetchArticleHtml";
import { readJsonBody } from "@/lib/readJsonBody";
import { jsonError, logRouteError } from "@/lib/apiErrors";
import { checkRateLimit, LIMITS } from "@/lib/rateLimit";
import { isUnsafeUrlError } from "@/lib/urlSafety";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_URL_LENGTH = 2048;

export async function POST(request: NextRequest) {
  try {
    const limited = checkRateLimit(request, LIMITS.fetchNews);
    if (limited) return limited;

    const parsed = await readJsonBody<{ url?: string }>(request, { maxChars: 10_000 });
    if (!parsed.ok) return parsed.response;
    const { url } = parsed.data;
    if (!url || typeof url !== "string") {
      return jsonError("URL is required", 400, { code: "BAD_REQUEST" });
    }
    if (url.length > MAX_URL_LENGTH) {
      return jsonError("URL is too long", 400, { code: "INVALID_URL" });
    }

    try {
      new URL(url);
    } catch {
      return jsonError("Invalid URL", 400, { code: "INVALID_URL" });
    }

    const data = await extractArticleFromUrl(url);
    return NextResponse.json(data);
  } catch (e) {
    if (isUnsafeUrlError(e)) {
      return jsonError("That link can't be analyzed. Paste a public article URL, or paste the text instead.", 400, {
        code: "BLOCKED_URL",
      });
    }
    const message = e instanceof Error ? e.message : "Unknown error";
    logRouteError("fetch-news", e);
    return jsonError(`Could not fetch or parse article: ${message}`, 502, { code: "UPSTREAM_FETCH" });
  }
}
