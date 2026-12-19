/**
 * Shared cancellation + refund helpers.
 *
 * Used by:
 *   - /api/refund            (staff-initiated cancellation with policy refund)
 *   - /api/bookings PATCH    (status → CANCELLED must release rooms AND refund)
 *   - /api/bookings DELETE   (destructive path - full refund of what was paid)
 *   - /api/guest-booking     (auto-refund when a booking fails AFTER payment)
 *
 * MONEY RULES:
 *   1. Refunds are computed on the amount the guest ACTUALLY PAID
 *      (advance for RAZORPAY_ADVANCE bookings) - never on the full stay
 *      amount when only a 20% advance was charged.
 *   2. If a real Razorpay paymentId exists, an actual refund API call is
 *      made. If it fails, a staff notification is created so a human
 *      processes the refund manually (no silent money retention).
 *   3. COD / cash bookings have no online payment - refund is marked
 *      NOT_APPLICABLE (cash settled at desk).
 */

import { db } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { withRetry } from "@/lib/retry";
import { broadcastToChannels } from "@/lib/channel-sync";

/* =====================================================================
 *  Payment info extraction
 * ===================================================================== */

/**
 * Extract the verified Razorpay paymentId stored in booking.notes.
 * Notes is a JSON string like: { ..., paymentId: "pay_xxx" }
 * Returns null for COD/cash/manual bookings.
 */
export function extractPaymentIdFromNotes(notes: string | null | undefined): string | null {
  if (!notes) return null;
  try {
    const parsed = JSON.parse(notes);
    const pid = parsed?.paymentId;
    if (typeof pid === "string" && /^pay_[A-Za-z0-9]+$/.test(pid) && !pid.startsWith("pay_demo_")) {
      return pid;
    }
  } catch {
    // notes may be plain text (walk-in / channel bookings) - no paymentId
  }
  return null;
}

/**
 * Amount the guest actually paid online (INR).
 * - RAZORPAY_ADVANCE: the advance that was charged (advanceAmount),
 *   falling back to full amount only if advanceAmount wasn't recorded.
 * - RAZORPAY_FULL / RAZORPAY / UPI / CARD (online, paid in full): amount.
 * - COD / cash / walk-in: 0 (settled at the desk, nothing to refund online).
 */
export function getPaidAmount(booking: {
  paymentMethod?: string | null;
  advanceAmount?: number | null;
  advancePaid?: boolean;
  amount: number;
}): number {
  const pm = booking.paymentMethod || "";
  const isOnline = pm.startsWith("RAZORPAY") || pm === "UPI" || pm === "CARD";
  if (!isOnline) return 0;
  if (pm === "RAZORPAY_ADVANCE") {
    return typeof booking.advanceAmount === "number" && booking.advanceAmount > 0
      ? booking.advanceAmount
      : booking.amount; // defensive: advance not recorded → assume full
  }
  return booking.amount;
}

/* =====================================================================
 *  Razorpay refund
 * ===================================================================== */

export interface RazorpayRefundResult {
  ok: boolean;
  refundId?: string;
  error?: string;
  skipped?: "no-payment-id" | "not-configured" | "zero-amount";
}

/**
 * Issue a REAL refund via Razorpay's refund API.
 *
 * AUDIT FIX (double-refund): the refund POST is NOT idempotent — if the
 * first call succeeds but the response is lost (timeout / connection
 * reset), the old withRetry wrapper re-POSTed and refunded TWICE. Now:
 *   1. GET the payment first (read-only, safe to retry) to read
 *      amount + amount_refunded,
 *   2. cap the refund at the un-refunded remaining balance,
 *   3. issue the refund POST exactly ONCE (no retry). A lost response
 *      becomes MANUAL_ACTION_REQUIRED — a human checks the dashboard —
 *      never a second automatic charge.
 */
export async function refundViaRazorpay(
  paymentId: string | null,
  amountINR: number,
): Promise<RazorpayRefundResult> {
  if (!paymentId) return { ok: false, skipped: "no-payment-id" };
  if (!(amountINR > 0)) return { ok: false, skipped: "zero-amount" };

  const keyId = await getSetting("RAZORPAY_KEY_ID");
  const keySecret = await getSetting("RAZORPAY_KEY_SECRET");
  if (!keyId || !keySecret) {
    return { ok: false, skipped: "not-configured", error: "Razorpay keys not configured" };
  }

  try {
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");

    // ── 1. Read the payment (safe to retry) ─────────────────────────
    const payRes = await withRetry(
      () =>
        fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
          headers: { Authorization: `Basic ${auth}` },
        }),
      { maxRetries: 2, circuitBreakerKey: "razorpay" },
    );
    if (!payRes.ok) {
      return { ok: false, error: `Payment lookup failed (HTTP ${payRes.status})` };
    }
    const payment = await payRes.json().catch(() => null as any);
    if (!payment || payment.status !== "captured") {
      return { ok: false, error: `Payment not refundable (status: ${payment?.status || "unknown"})` };
    }
    const paidINR = (payment.amount || 0) / 100;
    const refundedINR = (payment.amount_refunded || 0) / 100;
    const remainingINR = paidINR - refundedINR;
    if (remainingINR <= 0) {
      // Already fully refunded — nothing to do (treat as success no-op so
      // callers don't double-alert staff for a completed refund).
      return { ok: true, refundId: undefined };
    }
    // Cap at what's actually left on the payment.
    const refundINR = Math.min(Math.round(amountINR), Math.round(remainingINR));
    if (refundINR <= 0) return { ok: false, skipped: "zero-amount" };

    // ── 2. Issue the refund exactly once (NO retry) ─────────────────
    const res = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}/refund`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: refundINR * 100, // paise
        speed: "normal", // normal speed = no extra fee (instant costs ₹0.35)
      }),
    });

    const body = await res.text().catch(() => "");
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${body.slice(0, 300)}` };
    }
    let refundId: string | undefined;
    try {
      refundId = JSON.parse(body)?.id;
    } catch {
      // 200/201 with non-JSON body shouldn't happen, but don't fail on it
    }
    return { ok: true, refundId };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/* =====================================================================
 *  Policy refund computation
 * ===================================================================== */

export interface PolicyRefund {
  percent: number;
  amount: number;
  policy: string;
}

/**
 * Cancellation policy:
 *   - 7+ days before check-in: 90% of what was paid
 *   - 3-6 days before:         50%
 *   - <72 hours:                0% (can reschedule instead)
 * Applied to the amount the guest ACTUALLY paid (see getPaidAmount).
 */
export function computePolicyRefund(checkIn: Date, paidAmount: number): PolicyRefund {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const ci = new Date(checkIn);
  ci.setUTCHours(0, 0, 0, 0);
  const daysUntilCheckIn = Math.floor((ci.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

  if (daysUntilCheckIn >= 7) {
    return {
      percent: 90,
      amount: Math.min(Math.round(paidAmount * 0.9), paidAmount),
      policy: "90% refund (cancelled 7+ days before check-in)",
    };
  }
  if (daysUntilCheckIn >= 3) {
    return {
      percent: 50,
      amount: Math.min(Math.round(paidAmount * 0.5), paidAmount),
      policy: "50% refund (cancelled 3-6 days before check-in)",
    };
  }
  return {
    percent: 0,
    amount: 0,
    policy: "No refund (cancelled less than 72 hours before check-in - reschedule available)",
  };
}

/* =====================================================================
 *  Full cancellation flow
 * ===================================================================== */

export interface CancellationResult {
  refundPercent: number;
  refundAmount: number;
  paidAmount: number;
  policy: string;
  refundStatus: "REFUNDED" | "NOT_APPLICABLE" | "MANUAL_ACTION_REQUIRED" | "SKIPPED_NO_KEYS";
  refundId?: string;
  refundError?: string;
  availabilityRestored: number;
  channelsNotified: number;
}

interface CancellableBooking {
  id: string;
  reference: string;
  roomId: string;
  room: { slug: string; name: string; totalUnits: number };
  guestName: string;
  guestPhone: string;
  guestEmail?: string | null;
  checkIn: Date;
  checkOut: Date;
  nights: number;
  amount: number;
  status: string;
  source: string;
  paymentMethod?: string | null;
  advanceAmount?: number | null;
  advancePaid?: boolean;
  notes?: string | null;
}

/**
 * Cancel a booking end-to-end:
 *   1. Compute the refund (policy % or FULL) on the amount actually paid
 *   2. Issue the real Razorpay refund (if an online payment exists)
 *   3. Mark the booking CANCELLED with an audit note
 *   4. Restore availability for every blocked night
 *   5. Broadcast UNBLOCK to channel partners + realtime event
 *   6. Notify the guest (WhatsApp notification row)
 *   7. If the refund failed, create an URGENT staff notification
 *
 * Does NOT delete the booking - DELETE /api/bookings handles that separately.
 */
export async function processCancellation(opts: {
  booking: CancellableBooking;
  reason: string;
  /** POLICY = 90/50/0 by days; FULL = 100% of what was paid (admin correction) */
  refundMode: "POLICY" | "FULL";
  actorName?: string;
}): Promise<CancellationResult> {
  const { booking, reason, refundMode, actorName } = opts;

  // ── 0. Atomic claim (double-refund race) ───────────────────────────
  // Two concurrent staff requests (double-click, two tabs, refund + PATCH)
  // both used to read status=CONFIRMED and both refunded. This conditional
  // update is atomic: only ONE caller can flip a non-cancelled booking to
  // the transient CANCELLING state; the loser throws ALREADY_CANCELLED.
  const claimed = await db.booking.updateMany({
    where: { id: booking.id, status: { not: "CANCELLED" } },
    data: { status: "CANCELLING" },
  });
  if (claimed.count === 0) {
    throw new Error("ALREADY_CANCELLED");
  }

  // ── 1. Refund computation ─────────────────────────────────────────
  // Everything below runs under a guard: if any step throws, the booking is
  // restored to its original status so it isn't stranded in CANCELLING.
  try {
  const paidAmount = getPaidAmount(booking);
  const paymentId = extractPaymentIdFromNotes(booking.notes);
  const policyRefund =
    refundMode === "FULL"
      ? { percent: 100, amount: paidAmount, policy: "Full refund (admin-initiated cancellation)" }
      : computePolicyRefund(booking.checkIn, paidAmount);
  const refundAmount = policyRefund.amount;

  // ── 2. Real refund ────────────────────────────────────────────────
  let refundStatus: CancellationResult["refundStatus"] = "NOT_APPLICABLE";
  let refundId: string | undefined;
  let refundError: string | undefined;

  if (refundAmount > 0 && paymentId) {
    const r = await refundViaRazorpay(paymentId, refundAmount);
    if (r.ok) {
      refundStatus = "REFUNDED";
      refundId = r.refundId;
    } else if (r.skipped === "not-configured") {
      refundStatus = "SKIPPED_NO_KEYS";
      refundError = r.error;
    } else {
      refundStatus = "MANUAL_ACTION_REQUIRED";
      refundError = r.error;
    }
  } else if (refundAmount > 0 && !paymentId) {
    // Guest "paid" (advancePaid) but we have no real paymentId on record
    // (e.g. manual bank transfer) - staff must refund manually.
    refundStatus = "MANUAL_ACTION_REQUIRED";
    refundError = "No Razorpay paymentId on this booking - refund manually";
  }

  // ── 3. Mark cancelled (audit note) ────────────────────────────────
  const auditNote = [
    `[CANCELLED ${new Date().toLocaleString("en-IN")}]`,
    `Reason: ${reason}`,
    `Actor: ${actorName || "staff"}`,
    `Paid: ₹${paidAmount} · Refund: ${policyRefund.percent}% (₹${refundAmount}) · Status: ${refundStatus}`,
    refundId ? `Razorpay refundId: ${refundId}` : "",
    refundError ? `Refund error: ${refundError}` : "",
    `Policy: ${policyRefund.policy}`,
  ]
    .filter(Boolean)
    .join("\n");

  await db.booking.update({
    where: { id: booking.id },
    data: {
      status: "CANCELLED",
      notes: `${booking.notes || ""}\n\n${auditNote}`.trim(),
    },
  });

  // ── 4. Restore availability ───────────────────────────────────────
  // AUDIT FIXES:
  //  (a) Normalize checkIn to a UTC midnight before day-arithmetic — the
  //      raw stored value can carry a time component (iCal imports, older
  //      rows), which made the roomId_date lookup MISS and silently left
  //      rooms blocked forever.
  //  (b) Cap `available` at room.totalUnits — repeated restores (cancel +
  //      delete of an already-cancelled booking) used to inflate inventory
  //      above the physical room count → overbooking.
  const ci = new Date(booking.checkIn.getTime());
  ci.setUTCHours(0, 0, 0, 0);
  const totalUnits = booking.room.totalUnits || 1;
  let restored = 0;
  for (let i = 0; i < (booking.nights || 0); i++) {
    const d = new Date(ci.getTime() + i * 24 * 60 * 60 * 1000);
    try {
      const res = await db.availability.updateMany({
        where: {
          roomId: booking.roomId,
          date: d,
          available: { lt: totalUnits }, // never exceed physical capacity
        },
        data: { available: { increment: 1 }, lockedBy: null },
      });
      restored += res.count;
    } catch {
      // row doesn't exist for this night - nothing to restore
    }
  }

  // ── 5. Channel + realtime broadcast ───────────────────────────────
  let channelsNotified = 0;
  try {
    const syncResults = await broadcastToChannels({
      bookingId: booking.id,
      bookingRef: booking.reference,
      roomSlug: booking.room.slug,
      roomId: booking.roomId,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      sourceChannel: booking.source,
      action: "UNBLOCK",
    });
    channelsNotified = syncResults.length;
  } catch {
    // channels down - cancellation still stands
  }

  try {
    await fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "booking:cancelled",
        data: {
          reference: booking.reference,
          guestName: booking.guestName,
          roomSlug: booking.room.slug,
          refundPercent: policyRefund.percent,
          refundAmount,
          refundStatus,
          reason,
        },
      }),
    });
  } catch {}

  // ── 6. Guest notification ─────────────────────────────────────────
  const refundText =
    refundStatus === "REFUNDED"
      ? `₹${refundAmount} (${policyRefund.percent}%) has been refunded to your original payment method - it will reflect in 5-7 working days.`
      : refundStatus === "MANUAL_ACTION_REQUIRED"
        ? `A refund of ₹${refundAmount} (${policyRefund.percent}%) is due - our team will process it shortly.`
        : refundAmount > 0
          ? `Refund of ₹${refundAmount} (${policyRefund.percent}%) per policy: ${policyRefund.policy}`
          : `No refund is due as per policy: ${policyRefund.policy}`;

  await db.notification
    .create({
      data: {
        type: "WHATSAPP",
        recipient: booking.guestPhone,
        body: `Your booking ${booking.reference} (${booking.room.name}) has been cancelled. ${refundText}. Reference: ${booking.reference}. Contact +91-90908 20208 for assistance.`,
        status: "QUEUED",
        relatedRef: booking.reference,
      },
    })
    .catch(() => {});

  // ── 7. Staff alert when a refund needs manual action ──────────────
  if (refundStatus === "MANUAL_ACTION_REQUIRED" || refundStatus === "SKIPPED_NO_KEYS") {
    await db.notification
      .create({
        data: {
          type: "EMAIL",
          recipient: "bookings@guruvayurdham.co.in",
          subject: `[ACTION REQUIRED] Refund ₹${refundAmount} for ${booking.reference} not processed automatically`,
          body: `Booking ${booking.reference} (${booking.guestName}) was cancelled but the automatic refund FAILED.\n\nReason: ${refundError || "unknown"}\nAmount due: ₹${refundAmount} of ₹${paidAmount} paid\nPayment: ${paymentId || "no paymentId on record"}\n\nProcess this refund manually in the Razorpay dashboard.`,
          status: "QUEUED",
          relatedRef: booking.reference,
        },
      })
      .catch(() => {});
  }

  return {
    refundPercent: policyRefund.percent,
    refundAmount,
    paidAmount,
    policy: policyRefund.policy,
    refundStatus,
    refundId,
    refundError,
    availabilityRestored: restored,
    channelsNotified,
  };
  } catch (err) {
    // Never strand a booking in the transient CANCELLING state.
    await db.booking
      .update({ where: { id: booking.id }, data: { status: booking.status } })
      .catch(() => {});
    throw err;
  }
}
