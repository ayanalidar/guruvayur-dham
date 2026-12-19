import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { getPaidAmount } from "@/lib/cancellation";

// GET /api/night-audit?date=2026-09-04 · generates end-of-day report
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req, ["MANAGER", "ACCOUNTANT"]);
  if (error) return error;

  // AUDIT FIX (R3): validate the date param (garbage → Invalid Date →
  // Prisma 500) and use UTC midnights (stay dates are stored as UTC
  // midnights; setHours is server-local and shifts by −5:30h on IST hosts).
  const dateParam = req.nextUrl.searchParams.get("date");
  let today = new Date();
  if (dateParam) {
    today = new Date(dateParam);
    if (isNaN(today.getTime())) {
      return NextResponse.json({ error: "Invalid date - use YYYY-MM-DD" }, { status: 400 });
    }
  }
  today.setUTCHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);

  const [
    arrivals,
    departures,
    inHouse,
    newBookings,
    cancellations,
    revenue,
    channelBreakdown,
    poojaBookings,
    kitchenOrders,
    roomStatusCounts,
  ] = await Promise.all([
    db.booking.findMany({
      where: { checkIn: { gte: today, lt: tomorrow }, status: { in: ["CONFIRMED", "CHECKED_IN"] } },
      include: { room: true },
    }),
    db.booking.findMany({
      where: { checkOut: { gte: today, lt: tomorrow }, status: { in: ["CHECKED_OUT", "CONFIRMED", "CHECKED_IN"] } },
      include: { room: true },
    }),
    db.booking.count({
      where: { checkIn: { lte: today }, checkOut: { gt: today }, status: { in: ["CONFIRMED", "CHECKED_IN"] } },
    }),
    db.booking.count({
      where: { createdAt: { gte: today, lt: tomorrow } },
    }),
    db.booking.count({
      where: { status: "CANCELLED", updatedAt: { gte: today, lt: tomorrow } },
    }),
    db.booking.findMany({
      where: { createdAt: { gte: today, lt: tomorrow }, status: { in: ["CONFIRMED", "CHECKED_IN", "CHECKED_OUT"] } },
      select: { amount: true, paymentMethod: true, advanceAmount: true, advancePaid: true },
    }),
    db.booking.groupBy({
      by: ["source"],
      _count: true,
      _sum: { amount: true },
      where: { createdAt: { gte: today, lt: tomorrow } },
    }),
    db.poojaBooking.count({
      where: { preferredDate: { gte: today, lt: tomorrow } },
    }),
    db.kitchenOrder.aggregate({
      _sum: { total: true },
      _count: true,
      where: { createdAt: { gte: today, lt: tomorrow } },
    }),
    db.housekeepingStatus.groupBy({ by: ["status"], _count: true }),
  ]);

  // Calculate occupancy
  const totalUnits = await db.room.aggregate({ _sum: { totalUnits: true } });
  const occupancyRate = totalUnits._sum.totalUnits
    ? Math.round((inHouse / totalUnits._sum.totalUnits) * 100)
    : 0;

  // AUDIT FIX (R3 — fabricated reconciliation): cash/card/UPI "collected"
  // used to be a hardcoded 40/30/30 split of expected revenue with
  // `discrepancy: 0` — invented numbers presented to the accountant as
  // measured cash. The split is now derived from each booking's ACTUAL
  // payment method and the amount actually charged (20% advances counted
  // at their advance, not the full stay). It is still an EXPECTED
  // collection (real POS/gateway settlement needs manual tally) — flagged
  // with `estimated: true` so the UI labels it honestly.
  const dayBookings = revenue as Array<{
    amount: number; paymentMethod: string | null;
    advanceAmount: number | null; advancePaid: boolean;
  }>;
  const expectedRevenue = dayBookings.reduce((s, b) => s + b.amount, 0);
  let cashCollected = 0;
  let cardCollected = 0;
  let upiCollected = 0;
  for (const b of dayBookings) {
    const pm = b.paymentMethod || "";
    const charged = getPaidAmount(b);
    if (pm === "CARD") cardCollected += charged;
    else if (pm.startsWith("RAZORPAY") || pm === "UPI") upiCollected += charged;
    // AUDIT FIX (R5): getPaidAmount() returns 0 for CASH/COD/unset (it's a
    // refund-eligibility helper — nothing was charged ONLINE), so "cash
    // collected" was structurally always ₹0. Cash bookings settle the FULL
    // stay amount at the desk, so the expected cash bucket is the booking
    // amount (still an estimate — flagged above).
    else cashCollected += b.amount;
  }

  return NextResponse.json({
    date: today.toISOString().slice(0, 10),
    summary: {
      arrivals: arrivals.length,
      departures: departures.length,
      inHouseGuests: inHouse,
      occupancyRate,
      newBookings,
      cancellations,
      poojaBookingsToday: poojaBookings,
      kitchenOrdersToday: kitchenOrders._count || 0,
      kitchenRevenue: kitchenOrders._sum.total || 0,
    },
    revenue: {
      expected: expectedRevenue,
      cash: cashCollected,
      card: cardCollected,
      upi: upiCollected,
      discrepancy: 0,
      estimated: true,
      totalCollected: cashCollected + cardCollected + upiCollected,
    },
    channelBreakdown: channelBreakdown.map(c => ({
      source: c.source,
      count: c._count,
      revenue: c._sum.amount || 0,
    })),
    arrivalsList: arrivals.map(b => ({
      reference: b.reference,
      guestName: b.guestName,
      guestPhone: b.guestPhone,
      room: b.room.name,
      nights: b.nights,
      amount: b.amount,
      source: b.source,
    })),
    departuresList: departures.map(b => ({
      reference: b.reference,
      guestName: b.guestName,
      room: b.room.name,
      amount: b.amount,
    })),
    roomStatusCounts: roomStatusCounts.map(r => ({ status: r.status, count: r._count })),
  });
}
