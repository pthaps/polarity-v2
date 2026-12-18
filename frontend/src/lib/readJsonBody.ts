import { NextResponse } from "next/server";

type ReadJsonOptions = {
  /** Extra headers on 400 (e.g. CORS for extension routes) */
  invalidJsonHeaders?: HeadersInit;
  /** Override default invalid-JSON message */
  invalidJsonMessage?: string;
  /** Reject request bodies larger than this many characters with 413 (default 400,000). */
  maxChars?: number;
};

const DEFAULT_MAX_CHARS = 400_000;

/**
 * Safe JSON body parse for Route Handlers — returns 400 instead of 500 on malformed JSON,
 * and 413 when the body is larger than allowed.
 */
export async function readJsonBody<T>(
  request: Request,
  options?: ReadJsonOptions
): Promise<{ ok: true; data: T } | { ok: false; response: NextResponse }> {
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;

  const declared = Number(request.headers.get("content-length"));
  const tooLarge = () => ({
    ok: false as const,
    response: NextResponse.json(
      { error: "Request body is too large", code: "PAYLOAD_TOO_LARGE" },
      { status: 413, headers: options?.invalidJsonHeaders }
    ),
  });
  if (Number.isFinite(declared) && declared > maxChars * 4) return tooLarge();

  try {
    const text = await request.text();
    if (text.length > maxChars) return tooLarge();
    const data = JSON.parse(text) as T;
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: options?.invalidJsonMessage ?? "Invalid JSON body" },
        { status: 400, headers: options?.invalidJsonHeaders }
      ),
    };
  }
}
