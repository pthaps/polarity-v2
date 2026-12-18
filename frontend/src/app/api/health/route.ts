import { getCacheSize, clearExpired } from "@/lib/analysisCache";

export const dynamic = "force-dynamic";

export async function GET() {
  const expiredCleared = clearExpired();
  const cacheSize = getCacheSize();

  return Response.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    version: "2.0.0",
    cache: {
      entries: cacheSize,
      expiredCleared,
    },
    // Reports whether each service is configured (true/false only; no key values).
    services: {
      gemini: Boolean(process.env.GEMINI_API_KEY?.trim()),
      tavily: Boolean(process.env.TAVILY_API_KEY?.trim()),
      supabase: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_KEY),
    },
  });
}
