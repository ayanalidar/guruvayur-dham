import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { db } from "@/lib/db";
import { getSetting } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * POST /api/razorpay/webhook
 *
 * AUDIT FIX (missing reconciliation): no Razorpay webhook existed — if a
 * guest's browser died between the Razorpay checkout succeeding and
 * /api/guest-booking being called, money was captured with NO booking, NO
 * auto-refund and NO record anywhere except the Razorpay dashboard.
 *
 * Events handled:
 *   - payment.captured  → if no live booking holds this paymentId, raise an
 *                         urgent staff notification (orphan payment — either
 *                         complete the booking manually or refund).
 *   - refund.processed  → stamp the booking's notes with the refund record.
 *   - payment.failed    → logged for the audit trail.
 *
 * Security: HMAC-SHA256 signature over the raw body with the webhook
 * secret (RAZORPAY_WEBHOOK_SECRET, falling back to RAZORPAY_KEY_SECRET),
 * compared in constant time. Unconfigured → 503 fail-closed.
 * Idempotency: webhookDelivery rows keyed by (source=RAZORPAY,
 * eventType=razorpay event id) — redeliveries are skipped.
 */
export async function POST(req: NextRequest) {
  const secret =
    (await getSetting("RAZORPAY_WEBHOOK_SECRET")) ||
    (await getSetting("RAZORPAY_KEY_SECRET"));
  if (!secret) {
    return NextResponse.json(
      { error: "Webhook secret not configured — refusing to process." },
      { status: 503 },
    );
  }

  const rawBody = await req.text().catch(() => "");
  if (!rawBody) {
    return NextResponse.json({ error: "Empty body" }, { status: 400 });
  }

  const signature = req.headers.get("x-razorpay-signature") || "";
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  const signatureValid =
    sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  if (!signatureValid) {
    console.error("[razorpay-webhook] invalid signature");
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: any = null;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const eventId = String(event?.id || "");
  const eventType = String(event?.event || "unknown");
  const paymentEntity = event?.payload?.payment?.entity || {};
  const paymentId = String(paymentEntity.id || "");

  // ── Idempotency: skip redeliveries of the same event id ──────────────
  try {
    const existing = await db.webhookDelivery.findFirst({
      where: { source: "RAZORPAY", eventType: eventId },
      select: { id: true },
    });
    if (existing) {
      return NextResponse.json({ ok: true, deduped: true });
    }
  } catch {
    // proceed — better to process twice than to drop an event
  }

  const processMessage = await (async (): Promise<string> => {
    try {
      if (eventType === "payment.captured" && paymentId) {
        // Find a live (non-cancelled) booking created against this payment.
        const booking = await db.booking.findFirst({
          where: { notes: { contains: paymentId }, status: { not: "CANCELLED" } },
          select: { id: true, reference: true },
        });
        const amountINR = (paymentEntity.amount || 0) / 100;
        if (!booking) {
          // Orphan payment: money captured but no booking was ever created
          // (browser crash / network drop between checkout and booking).
          await db.notification.create({
            data: {
              type: "EMAIL",
              recipient: "bookings@guruvayurdham.co.in",
              subject: `[ACTION REQUIRED] Orphan Razorpay payment ${paymentId} (₹${amountINR}) — no booking exists`,
              body:
                `A Razorpay payment of ₹${amountINR} (${paymentId}) was captured but NO booking ` +
                `references it. The guest's browser probably closed before the booking was created.\n\n` +
                `Check the Razorpay dashboard for guest contact details, then either create the booking ` +
                `manually in the admin panel or refund the payment.\n\nEvent: ${eventType} (${eventId})`,
              status: "QUEUED",
              relatedRef: `RZP-${paymentId}`,
            },
          });
          return `orphan payment ₹${amountINR} flagged for staff action`;
        }
        return `booking ${booking.reference} holds this payment — OK`;
      }

      if (eventType === "refund.processed" && paymentId) {
        const booking = await db.booking.findFirst({
          where: { notes: { contains: paymentId } },
          select: { id: true, reference: true, notes: true },
        });
        if (booking) {
          const refundAmountINR = (paymentEntity.amount_refunded || 0) / 100;
          const stamp =
            `\n\n[REFUND CONFIRMED ${new Date().toISOString()}] Razorpay reports refund processed on ` +
            `${paymentId} (total refunded ₹${refundAmountINR}).`;
          if (!booking.notes?.includes("[REFUND CONFIRMED")) {
            await db.booking.update({
              where: { id: booking.id },
              data: { notes: `${booking.notes || ""}${stamp}` },
            });
          }
          return `refund stamped on booking ${booking.reference}`;
        }
        return "refund event for unknown payment — logged";
      }

      return `event ${eventType} acknowledged`;
    } catch (e: any) {
      return `processing error: ${e?.message || e}`;
    }
  })();

  // ── Record the delivery (audit trail + idempotency marker) ──────────
  await db.webhookDelivery
    .create({
      data: {
        source: "RAZORPAY",
        eventType: eventId || eventType,
        payload: rawBody.slice(0, 5000),
        status: "PROCESSED",
        message: processMessage,
        ipAddress: req.headers.get("x-forwarded-for") || "unknown",
      },
    })
    .catch(() => {});

  // Always 200 for valid-signature events so Razorpay stops redelivering.
  return NextResponse.json({ ok: true, event: eventType, message: processMessage });
}
