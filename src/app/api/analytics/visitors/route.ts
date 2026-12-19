import { NextResponse } from "next/server";
import { db } from "@/lib/db";

// CRITICAL: opt out of Next.js static caching.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

/**
 * GET /api/analytics/visitors
 *
 * AUDIT FIX (R3): the Footer's live visitor counter called the
 * STAFF-ONLY /api/analytics — guests always got 401, the counter was stuck
 * at its hardcoded baseline forever, and every page fired a failing
 * authenticated request every 60 seconds. This tiny public endpoint
 * returns just the total tracked page-view count (no PII, no funnels).
 */
export async function GET() {
  try {
    const visitors = await db.analyticsEvent.count({
      where: { eventType: "PAGE_VIEW" },
    });
    return NextResponse.json(
      { visitors },
      { headers: { "Cache-Control": "public, max-age=60" } },
    );
  } catch {
    return NextResponse.json({ visitors: 0 }, { status: 200 });
  }
}
