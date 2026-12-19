import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";
import { safeJsonBody } from "@/lib/api-safe";

/**
 * POST /api/analytics body schema.
 * eventType is a known enum OR any custom string capped at 50 chars (so
 * callers can introduce new event names without a deploy, but can't blow
 * up the DB column with a 10KB blob).
 * properties is a free-form object but size-guarded to 10KB below.
 */
const TrackEventSchema = z.object({
  eventType: z.enum([
    "PAGE_VIEW", "BOOKING_STARTED", "BOOKING_COMPLETED",
    "ROOM_VIEW", "POOJA_VIEW", "CTA_CLICK", "SEARCH",
    "SCROLL_DEPTH", "SESSION_START", "SESSION_END",
    // Popup analytics - tracked by PopupCoordinator + individual popup
    // components. Used by the AdminHub "Popup Performance" card to
    // show conversion rate per popup type.
    "POPUP_SHOWN", "POPUP_DISMISSED", "POPUP_CTA_CLICKED",
  ]).or(z.string().max(50)), // allow custom events but cap length
  page: z.string().max(500).optional(),
  properties: z.record(z.string(), z.any()).optional(),
});

/**
 * GET /api/analytics
 * Returns analytics dashboard data
 * Query: ?days=30
 */
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const days = parseInt(req.nextUrl.searchParams.get("days") || "30");
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);

  // ===== BOOKING FUNNEL =====
  const totalVisitors = await db.analyticsEvent.count({
    where: { createdAt: { gte: startDate }, eventType: "PAGE_VIEW" },
  });
  const bookingStarted = await db.analyticsEvent.count({
    where: { createdAt: { gte: startDate }, eventType: "BOOKING_STARTED" },
  });
  const bookingCompleted = await db.analyticsEvent.count({
    where: { createdAt: { gte: startDate }, eventType: "BOOKING_COMPLETED" },
  });

  const conversionRate = totalVisitors > 0
    ? Math.round((bookingCompleted / totalVisitors) * 100 * 100) / 100
    : 0;
  const startRate = totalVisitors > 0
    ? Math.round((bookingStarted / totalVisitors) * 100 * 100) / 100
    : 0;
  const completionRate = bookingStarted > 0
    ? Math.round((bookingCompleted / bookingStarted) * 100 * 100) / 100
    : 0;

  // ===== REVENUE TRENDS (daily) =====
  const bookings = await db.booking.findMany({ take: 1000,
    where: { createdAt: { gte: startDate }, status: { in: ["CONFIRMED", "CHECKED_IN", "CHECKED_OUT"] } },
    orderBy: { createdAt: "asc" },
  });

  const revenueByDay: Record<string, { revenue: number; count: number }> = {};
  for (const b of bookings) {
    const day = new Date(b.createdAt).toISOString().slice(0, 10);
    if (!revenueByDay[day]) revenueByDay[day] = { revenue: 0, count: 0 };
    revenueByDay[day].revenue += b.amount;
    revenueByDay[day].count++;
  }

  const revenueTrend = Object.entries(revenueByDay).map(([date, data]) => ({
    date,
    revenue: data.revenue,
    bookings: data.count,
  })).sort((a, b) => a.date.localeCompare(b.date));

  // ===== CHANNEL PERFORMANCE =====
  const channelStats = await db.booking.groupBy({
    by: ["source"],
    _count: true,
    _sum: { amount: true },
    where: { createdAt: { gte: startDate } },
  });

  // ===== ROOM PERFORMANCE =====
  const roomStats = await db.booking.findMany({ take: 1000,
    where: { createdAt: { gte: startDate } },
    include: { room: true },
  });
  const roomMap: Record<string, { name: string; bookings: number; revenue: number }> = {};
  for (const b of roomStats) {
    const key = b.room.slug;
    if (!roomMap[key]) roomMap[key] = { name: b.room.name, bookings: 0, revenue: 0 };
    roomMap[key].bookings++;
    roomMap[key].revenue += b.amount;
  }
  const roomPerformance = Object.values(roomMap).sort((a, b) => b.revenue - a.revenue);

  // ===== OCCUPANCY FORECAST (next 14 days) =====
  // AUDIT FIX (R3 — up to 400% occupancy): the old loop subtracted each
  // per-room `available` from the PROPERTY-WIDE unit total (15) — 5 room
  // types with full rows produced "60 booked of 15" → 400% occupancy.
  // Booked units are now computed per room against that room's own
  // totalUnits, and a room with NO availability row for a date counts as
  // 0 booked (missing row = fully available). One query covers all 14 days.
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const forecast: Array<{ date: string; occupancy: number; booked: number; total: number }> = [];
  const activeRooms = await db.room.findMany({
    where: { active: true },
    select: { id: true, totalUnits: true },
  });
  const totalUnitsNum = activeRooms.reduce((s, r) => s + r.totalUnits, 0) || 15;
  const unitByRoom = new Map(activeRooms.map((r) => [r.id, r.totalUnits]));

  const forecastEnd = new Date(today.getTime() + 14 * 24 * 60 * 60 * 1000);
  const forecastRows = await db.availability.findMany({
    where: { date: { gte: today, lt: forecastEnd }, roomId: { in: activeRooms.map((r) => r.id) } },
    select: { roomId: true, date: true, available: true },
  });
  // bookedUnits: ISO date -> units booked (rows only; missing row = 0)
  const bookedByDate = new Map<string, number>();
  for (const row of forecastRows) {
    const iso = row.date.toISOString().slice(0, 10);
    const roomUnits = unitByRoom.get(row.roomId) || 0;
    const booked = Math.max(0, roomUnits - row.available);
    bookedByDate.set(iso, (bookedByDate.get(iso) || 0) + booked);
  }

  for (let i = 0; i < 14; i++) {
    const date = new Date(today.getTime() + i * 24 * 60 * 60 * 1000);
    const iso = date.toISOString().slice(0, 10);
    const booked = bookedByDate.get(iso) || 0;
    const occupancy = totalUnitsNum > 0 ? Math.min(100, Math.round((booked / totalUnitsNum) * 100)) : 0;
    forecast.push({
      date: iso,
      occupancy,
      booked,
      total: totalUnitsNum,
    });
  }

  // ===== REVIEW SENTIMENT (simplified keyword-based) =====
  const reviews = await db.review.findMany({ take: 1000,
    where: { published: true, reviewDate: { gte: startDate } },
    select: { text: true, rating: true },
  });
  const positiveKeywords = ["clean", "comfortable", "excellent", "amazing", "perfect", "friendly", "helpful", "divine", "blessed", "peaceful", "warm", "luxury", "beautiful", "recommend", "best"];
  const negativeKeywords = ["dirty", "noisy", "small", "broken", "rude", "slow", "bad", "poor", "disappointing", "uncomfortable", "overpriced"];
  let positiveCount = 0, negativeCount = 0;
  for (const r of reviews) {
    const text = r.text.toLowerCase();
    if (positiveKeywords.some(k => text.includes(k))) positiveCount++;
    if (negativeKeywords.some(k => text.includes(k))) negativeCount++;
  }
  const sentimentScore = reviews.length > 0
    ? Math.round(((positiveCount - negativeCount) / reviews.length) * 100)
    : 0;

  return NextResponse.json({
    funnel: {
      visitors: totalVisitors,
      bookingStarted,
      bookingCompleted,
      conversionRate,
      startRate,
      completionRate,
    },
    revenueTrend,
    channelPerformance: channelStats.map(c => ({
      source: c.source,
      bookings: c._count,
      revenue: c._sum.amount || 0,
    })),
    roomPerformance,
    occupancyForecast: forecast,
    reviewSentiment: {
      totalReviews: reviews.length,
      positiveMentions: positiveCount,
      negativeMentions: negativeCount,
      sentimentScore, // -100 to 100
      rating: "positive" as const,
    },
    // ===== POPUP PERFORMANCE =====
    // Aggregates POPUP_SHOWN / POPUP_DISMISSED / POPUP_CTA_CLICKED events
    // by popupType (festival | welcome) so the AdminHub card can show
    // per-popup conversion rate (shown → CTA clicked). The festival slug
    // is also included so admin can see which festivals drove bookings.
    popups: await (async () => {
      const popupEvents = await db.analyticsEvent.findMany({
        where: {
          createdAt: { gte: startDate },
          eventType: { in: ["POPUP_SHOWN", "POPUP_DISMISSED", "POPUP_CTA_CLICKED"] },
        },
        select: { eventType: true, properties: true, createdAt: true },
      });
      // Group by popupType (from properties.popupType)
      const byType: Record<string, { shown: number; dismissed: number; ctaClicked: number }> = {};
      for (const e of popupEvents) {
        const props = (e.properties as any) || {};
        const popupType = props.popupType || "unknown";
        if (!byType[popupType]) byType[popupType] = { shown: 0, dismissed: 0, ctaClicked: 0 };
        if (e.eventType === "POPUP_SHOWN") byType[popupType].shown++;
        else if (e.eventType === "POPUP_DISMISSED") byType[popupType].dismissed++;
        else if (e.eventType === "POPUP_CTA_CLICKED") byType[popupType].ctaClicked++;
      }
      return Object.entries(byType).map(([type, counts]) => ({
        popupType: type,
        ...counts,
        // CTA click rate = clicked / shown (i.e. of the people who saw
        // the popup, what % clicked the CTA button)
        ctaRate: counts.shown > 0
          ? Math.round((counts.ctaClicked / counts.shown) * 100 * 100) / 100
          : 0,
        // Dismiss rate = dismissed / shown (high dismiss rate = popup is
        // annoying or irrelevant — admin should rewrite copy or disable)
        dismissRate: counts.shown > 0
          ? Math.round((counts.dismissed / counts.shown) * 100 * 100) / 100
          : 0,
      }));
    })(),
    summary: {
      totalRevenue: bookings.reduce((s, b) => s + b.amount, 0),
      totalBookings: bookings.length,
      avgBookingValue: bookings.length > 0 ? Math.round(bookings.reduce((s, b) => s + b.amount, 0) / bookings.length) : 0,
      period: `${days} days`,
    },
  });
}

/**
 * POST /api/analytics
 * Track an analytics event - PUBLIC (called by guests via use-analytics.ts).
 * Rate-limited to prevent spam (60 events/min/IP - covers normal browsing).
 * body: { eventType, page?, properties? }
 */
export async function POST(req: NextRequest) {
  // Rate limit - guests fire ~1 event per page view, so 60/min is plenty.
  const rl = await rateLimit(req, { window: 60, max: 60, key: "analytics:track" });
  if (!rl.ok) return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });

  const parsed = TrackEventSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { eventType, page, properties } = parsed.data;

  // Size guard: reject oversized properties payloads (prevents DB bloat from
  // a single malicious event with a 10MB properties blob). 10KB is plenty
  // for any legitimate analytics payload (we only store ~30 fields max).
  if (properties && JSON.stringify(properties).length >= 10000) {
    return NextResponse.json(
      { error: "Properties payload too large (max 10KB)" },
      { status: 400 }
    );
  }

  const ip = req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "unknown";
  const ua = req.headers.get("user-agent") || "unknown";
  const referrer = req.headers.get("referer") || null;

  // Get session ID from cookie (or generate one)
  const cookie = req.headers.get("cookie") || "";
  const sessionMatch = cookie.match(/(?:__Host-)?session_token=([^;]+)/);

  // FUNCTIONAL (Round 3 F16 fix): populate userId when caller is logged in.
  // Was: schema has userId column but POST never set it; couldn't break
  // funnel by logged-in vs anonymous.
  let userId: string | null = null;
  if (sessionMatch) {
    try {
      const session = await db.session.findUnique({
        where: { token: sessionMatch[1] },
        select: { userId: true, expiresAt: true },
      });
      if (session && session.expiresAt > new Date()) {
        userId = session.userId;
      }
    } catch {}
  }

  await db.analyticsEvent.create({
    data: {
      eventType,
      page: page || null,
      sessionId: sessionMatch?.[1]?.slice(0, 16) || null,
      userId, // F16 fix - now populated when caller is authed
      properties: properties ? JSON.stringify(properties) : null,
      referrer,
      userAgent: ua,
      ipAddress: ip,
    },
  });

  return NextResponse.json({ ok: true });
}
