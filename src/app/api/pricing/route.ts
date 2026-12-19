import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { calculateRoomPrice, validateCoupon, checkEarlyBirdCampaign } from "@/lib/pricing";
import { rateLimit } from "@/lib/rate-limiter";

// NOTE (audit fix): `export { markCouponUsed }` was removed — non-handler
// exports are invalid in a Next.js route file and can fail the build's
// route-type check.

// Parse a stay date ("YYYY-MM-DD") as a UTC midnight — timezone-safe.
// AUDIT FIX: the old local `setHours(0,0,0,0)` normalization shifted the
// instant by −5.5h on an IST server, and the pricing engine's UTC
// re-normalization then snapped it to the PREVIOUS day: guests were quoted
// weekend rates for the wrong nights.
function parseStayDate(s: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00.000Z`);
  const d = new Date(s);
  if (!isNaN(d.getTime())) d.setUTCHours(0, 0, 0, 0);
  return d;
}

// GET /api/pricing?roomSlug=xxx&checkIn=2026-09-10&checkOut=2026-09-12
// Returns the dynamic price breakdown for a room
export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const roomSlug = searchParams.get("roomSlug");
  const checkIn = searchParams.get("checkIn");
  const checkOut = searchParams.get("checkOut");

  if (!roomSlug || !checkIn || !checkOut) {
    return NextResponse.json({ error: "roomSlug, checkIn, checkOut required" }, { status: 400 });
  }

  const ci = parseStayDate(checkIn);
  const co = parseStayDate(checkOut);
  // AUDIT FIX: no order/date validation — reversed or past dates produced a
  // ₹0 / 0-night quote that flowed all the way into the payment step.
  if (isNaN(ci.getTime()) || isNaN(co.getTime())) {
    return NextResponse.json({ error: "Invalid check-in/check-out date" }, { status: 400 });
  }
  if (co <= ci) {
    return NextResponse.json({ error: "Check-out must be after check-in" }, { status: 400 });
  }
  const nights = Math.round((co.getTime() - ci.getTime()) / (1000 * 60 * 60 * 24));
  if (nights > 30) {
    return NextResponse.json({ error: "Online bookings are limited to 30 nights" }, { status: 400 });
  }

  // AUDIT FIX (R4 — deactivated rooms were quotable): the booking page
  // prices every selected room through this endpoint, but it never checked
  // room.active — a room the admin took off sale was still quoted (and
  // bookable via /api/guest-booking, fixed separately). Fail fast here so
  // the UI never offers a delisted room in the first place.
  const roomRow = await db.room.findUnique({ where: { slug: roomSlug }, select: { active: true } });
  if (!roomRow) {
    return NextResponse.json({ error: "Room not found" }, { status: 404 });
  }
  if (!roomRow.active) {
    return NextResponse.json({ error: "This room is currently unavailable" }, { status: 404 });
  }

  let pricing;
  try {
    pricing = await calculateRoomPrice(roomSlug, ci, co);
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Room not found" }, { status: 404 });
  }
  const earlyBird = await checkEarlyBirdCampaign(ci);

  let finalTotal = pricing.totalPrice;
  let earlyBirdDiscount = 0;
  if (earlyBird.active) {
    earlyBirdDiscount = Math.round((finalTotal * earlyBird.discountPercent) / 100);
    finalTotal -= earlyBirdDiscount;
  }

  return NextResponse.json({
    roomSlug,
    checkIn: ci,
    checkOut: co,
    nights: pricing.perNightPrices.length,
    perNightPrices: pricing.perNightPrices,
    baseTotal: pricing.breakdown.reduce((s, b) => s + b.basePrice, 0),
    dynamicTotal: pricing.totalPrice,
    earlyBird: { active: earlyBird.active, discountPercent: earlyBird.discountPercent, discount: earlyBirdDiscount, campaignName: earlyBird.campaignName },
    finalTotal,
    breakdown: pricing.breakdown,
  });
}

// POST /api/pricing/validate-coupon · validate a coupon against an amount
// AUDIT FIX: no schema + no rate limit — `validateCoupon(undefined, …)`
// 500'd, and the endpoint was an unlimited coupon-enumeration oracle.
const ValidateSchema = z.object({
  code: z.string().min(1).max(50),
  bookingAmount: z.coerce.number().min(0).max(10000000),
});

export async function POST(req: NextRequest) {
  const rl = await rateLimit(req, { window: 60, max: 20, key: "pricing-validate" });
  if (!rl.ok) {
    return NextResponse.json({ error: "Too many requests. Please wait a moment." }, { status: 429 });
  }

  let body: any = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = ValidateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { valid: false, message: "Invalid input", error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { code, bookingAmount } = parsed.data;
  const result = await validateCoupon(code, bookingAmount);
  return NextResponse.json(result);
}
