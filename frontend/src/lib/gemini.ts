import { GoogleGenerativeAI } from "@google/generative-ai";

/** Unversioned 1.5 IDs often 404 on v1beta; use current stable / aliases. */
const FALLBACK_MODELS = [
  "gemini-2.5-flash-lite",
  "gemini-flash-latest",
] as const;

function extractResponseText(result: {
  response: {
    text: () => string;
    candidates?: Array<{
      finishReason?: string;
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };
}): string {
  try {
    const t = result.response.text();
    if (t?.trim()) return t.trim();
  } catch {
    /* use candidates below */
  }
  const c = result.response.candidates?.[0];
  const parts = c?.content?.parts;
  if (parts?.length) {
    const combined = parts
      .map((p) => (p && typeof p.text === "string" ? p.text : ""))
      .join("");
    if (combined.trim()) return combined.trim();
  }
  const reason = c?.finishReason ?? "unknown";
  throw new Error(
    `Gemini returned no usable text (finishReason: ${reason}). Try another article or check API key / model access.`
  );
}

export function getGeminiApiKey(): string {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) {
    throw new Error("GEMINI_API_KEY is not set");
  }
  return key;
}

export const DEFAULT_GEMINI_MODEL =
  process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";

/** Max time for a single Gemini request. */
const REQUEST_TIMEOUT_MS = 25_000;
/** Don't start another attempt with less than this left in the budget. */
const MIN_ATTEMPT_MS = 3_000;

export type GeminiOptions = {
  /** Absolute time (Date.now() ms) by which this call must be finished, retries included. */
  deadline?: number;
};

export class GeminiBudgetError extends Error {
  constructor() {
    super("Gemini time budget exhausted");
    this.name = "GeminiBudgetError";
  }
}

async function generateWithModel(
  apiKey: string,
  modelName: string,
  prompt: string,
  timeoutMs: number
): Promise<string> {
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({ model: modelName }, { timeout: timeoutMs });
  const result = await model.generateContent(prompt);
  return extractResponseText(result);
}

/** Only these mean "this model name doesn't exist for us", the one case where trying another model helps. */
const MODEL_NOT_FOUND = /\[404 |is not found|not supported for generateContent/i;
/** Overload / rate-limit errors worth a short retry. Timeouts are deliberately NOT retried (double cost). */
const RETRYABLE = /\[429 |\[503 |RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded/i;

/**
 * Single retry layer for Gemini (callers must not wrap this in their own retry loop).
 *
 * Cost/time guarantees:
 *  - each request is aborted after 25s (or sooner if the overall `deadline` is closer);
 *  - rate-limit/overload errors get at most two short jittered retries (~2s, ~4s);
 *  - timeouts are never retried, and fallback models are only tried when the model name itself is invalid;
 *  - nothing starts once the overall deadline is within 3s.
 * Note: aborting is client-side only, so Google may still bill a request that we stopped waiting for.
 */
export async function generateGeminiText(prompt: string, opts: GeminiOptions = {}): Promise<string> {
  const apiKey = getGeminiApiKey();
  const primary = DEFAULT_GEMINI_MODEL;
  const maxRetries = 3;
  const deadline = opts.deadline ?? Date.now() + 60_000;
  let lastErr: unknown;

  const remaining = () => deadline - Date.now();

  async function attempt(modelName: string): Promise<string> {
    let err: unknown;
    for (let i = 0; i < maxRetries; i++) {
      if (remaining() < MIN_ATTEMPT_MS) throw err ?? new GeminiBudgetError();
      try {
        return await generateWithModel(apiKey, modelName, prompt, Math.min(REQUEST_TIMEOUT_MS, remaining()));
      } catch (e) {
        err = e;
        const msg = e instanceof Error ? e.message : String(e);
        if (RETRYABLE.test(msg) && i < maxRetries - 1) {
          const delay = 1500 * (i + 1) + Math.floor(Math.random() * 500) + i * 500;
          if (remaining() - delay < MIN_ATTEMPT_MS) throw e;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw e;
      }
    }
    throw err;
  }

  try {
    return await attempt(primary);
  } catch (e) {
    lastErr = e;
    const msg = e instanceof Error ? e.message : String(e);
    if (MODEL_NOT_FOUND.test(msg)) {
      for (const name of FALLBACK_MODELS) {
        if (name === primary || remaining() < MIN_ATTEMPT_MS) continue;
        try {
          return await attempt(name);
        } catch (e2) {
          lastErr = e2;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}
