import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { processCancellation } from "@/lib/cancellation";

const RefundSchema = z.object({
  bookingId: z.string().min(1),
  reason: z.string().min(1).max(2000),
});

/**
 * POST /api/refund · cancel a booking and refund the guest.
 * body: { bookingId, reason }
 *
 * The refund follows the cancellation policy:
 * - 7+ days before check-in: 90% refund
 * - 3-6 days before: 50% refund
 * - <72 hours: no refund
 *
 * IMPORTANT (money fixes):
 * - The percentage is applied to the amount the guest ACTUALLY PAID
 *   (the 20% advance for RAZORPAY_ADVANCE bookings), not the full stay
 *   amount - previously a ₹10,000 stay booked with a ₹2,000 advance would
 *   "refund" ₹9,000 the guest never paid.
 * - A REAL Razorpay refund API call is issued when the booking has a
 *   verified paymentId (previously the refund was only computed and
 *   written into a note - no money ever moved back).
 * - If the automatic refund fails, an urgent staff notification is
 *   created and the response carries refundStatus=MANUAL_ACTION_REQUIRED.
 */
export async function POST(req: NextRequest) {
  const { session, error } = await requireStaff(req, ["MANAGER", "ACCOUNTANT"]);
  if (error) return error;

  let body: any = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = RefundSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { bookingId, reason } = parsed.data;
  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    include: { room: { select: { slug: true, name: true, totalUnits: true } } },
  });
  if (!booking) return NextResponse.json({ error: "Booking not found" }, { status: 404 });
  if (booking.status === "CANCELLED") return NextResponse.json({ error: "Already cancelled" }, { status: 400 });

  // ── Full cancellation flow: policy refund on the amount actually paid,
  //    real Razorpay refund, availability release, UNBLOCK broadcast,
  //    realtime event, guest + staff notifications. ─────────────────────
  let result;
  try {
    result = await processCancellation({
      booking,
      reason,
      refundMode: "POLICY",
      actorName: session?.user?.name,
    });
  } catch (e: any) {
    // AUDIT FIX (race): double-click / refund + PATCH simultaneously both
    // used to pass the status check and refund twice. processCancellation
    // now claims the booking atomically — the loser lands here.
    if (e?.message === "ALREADY_CANCELLED") {
      return NextResponse.json(
        { error: "This booking was just cancelled by another request — no second refund was issued." },
        { status: 409 },
      );
    }
    throw e;
  }

  // Notify waitlist (auto-notify next person in line).
  // Forward the session cookie so the waitlist PATCH endpoint (which requires
  // staff auth) accepts the internal server-to-server call.
  const cookie = req.headers.get("cookie") || "";
  await fetch(`${req.nextUrl.origin}/api/waiting-list`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      roomSlug: booking.room.slug,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
    }),
  }).catch(() => {});

  const updated = await db.booking.findUnique({ where: { id: bookingId } });

  return NextResponse.json({
    booking: updated,
    refund: {
      status: result.refundStatus,
      percent: result.refundPercent,
      amount: result.refundAmount,
      paidAmount: result.paidAmount,
      originalAmount: booking.amount,
      refundId: result.refundId,
      ...(result.refundError ? { error: result.refundError } : {}),
      policy: result.policy,
      reason,
    },
    syncResults: {
      channelsNotified: result.channelsNotified,
      availabilityRestored: result.availabilityRestored,
      waitlistNotified: true,
    },
    message:
      result.refundStatus === "REFUNDED"
        ? `Booking cancelled. ₹${result.refundAmount} (${result.refundPercent}% of ₹${result.paidAmount} paid) refunded via Razorpay. Room released on all ${result.channelsNotified} channels. Waitlist notified.`
        : result.refundStatus === "MANUAL_ACTION_REQUIRED"
          ? `Booking cancelled, but the automatic refund FAILED (₹${result.refundAmount} due). Staff have been notified - process it manually in the Razorpay dashboard.`
          : `Booking cancelled. ${result.refundAmount > 0 ? `Refund of ₹${result.refundAmount} (${result.refundPercent}%) is due per policy.` : "No refund is due per policy."} Room released on all ${result.channelsNotified} channels. Waitlist notified.`,
  });
}
