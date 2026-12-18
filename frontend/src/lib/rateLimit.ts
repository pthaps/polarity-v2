import { NextResponse } from "next/server";

/**
 * Best-effort sliding-window limiter, per server instance.
 *
 * On serverless hosts each instance keeps its own counters, so this slows scripts down but is NOT a
 * hard guarantee. The durable per-user quota (3 free checks, then a subscription) lives in the
 * database and replaces this as the real cost control.
 */
type Bucket = { hits: number[] };
const buckets = new Map<string, Bucket>();
let lastSweep = 0;

export type RateLimitRule = {
  /** Name of the endpoint group, used in the key. */
  name: string;
  limit: number;
  windowMs: number;
};

export function getClientIp(request: Request): string {
  const h = request.headers;
  const real = h.get("x-real-ip")?.trim();
  if (real) return real;
  const fwd = h.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim() || "unknown";
  return "unknown";
}

function sweep(now: number) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [key, b] of buckets) {
    if (!b.hits.length || now - b.hits[b.hits.length - 1] > 60 * 60_000) buckets.delete(key);
  }
}

/** Returns null if allowed, or a 429 response if the caller is over the limit. */
export function checkRateLimit(
  request: Request,
  rule: RateLimitRule,
  extraHeaders?: HeadersInit
): NextResponse | null {
  const now = Date.now();
  sweep(now);

  const key = `${rule.name}:${getClientIp(request)}`;
  const bucket = buckets.get(key) ?? { hits: [] };
  bucket.hits = bucket.hits.filter((t) => now - t < rule.windowMs);

  if (bucket.hits.length >= rule.limit) {
    const retryAfter = Math.max(1, Math.ceil((bucket.hits[0] + rule.windowMs - now) / 1000));
    buckets.set(key, bucket);
    return NextResponse.json(
      { error: "Too many requests. Please wait a bit and try again.", code: "RATE_LIMITED" },
      { status: 429, headers: { ...(extraHeaders as Record<string, string>), "Retry-After": String(retryAfter) } }
    );
  }

  bucket.hits.push(now);
  buckets.set(key, bucket);
  return null;
}

export const LIMITS = {
  analyze: { name: "analyze", limit: 10, windowMs: 60 * 60_000 },
  fetchNews: { name: "fetch-news", limit: 30, windowMs: 60 * 60_000 },
  extensionAnalyze: { name: "extension-analyze", limit: 15, windowMs: 60 * 60_000 },
  feedback: { name: "feedback", limit: 20, windowMs: 60 * 60_000 },
} satisfies Record<string, RateLimitRule>;
