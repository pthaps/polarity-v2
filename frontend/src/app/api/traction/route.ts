import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { jsonError, logRouteError } from "@/lib/apiErrors";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    if (!supabase) {
      return jsonError("Supabase not configured", 503, { code: "NO_SUPABASE" });
    }

    const [analysesRes, feedbackRes, recentRes] = await Promise.all([
      supabase.from("analyses").select("id", { count: "exact", head: true }),
      supabase.from("feedback").select("rating", { count: "exact" }),
      supabase.from("analyses").select("url, title, created_at").order("created_at", { ascending: false }).limit(5),
    ]);

    if (analysesRes.error) console.error("[traction] analyses count", analysesRes.error);
    if (feedbackRes.error) console.error("[traction] feedback", feedbackRes.error);
    if (recentRes.error) console.error("[traction] recent analyses", recentRes.error);

    const totalAnalyses = analysesRes.count ?? 0;
    const feedbackRows = feedbackRes.data ?? [];
    const totalFeedback = feedbackRes.count ?? feedbackRows.length;
    const positiveCount = feedbackRows.filter((r) => r.rating === "yes").length;
    const positiveRate = totalFeedback > 0 ? Math.round((positiveCount / totalFeedback) * 100) : null;
    // This endpoint is public: strip query strings/fragments so private tokens in analyzed URLs never leak.
    const recentAnalyses = (recentRes.data ?? []).map((r) => ({
      ...r,
      url: typeof r.url === "string" ? r.url.split(/[?#]/)[0] : r.url,
    }));

    return NextResponse.json({ totalAnalyses, totalFeedback, positiveRate, recentAnalyses });
  } catch (e) {
    logRouteError("traction", e);
    return jsonError("Failed to load traction metrics", 500, { code: "TRACTION_ERROR" });
  }
}
