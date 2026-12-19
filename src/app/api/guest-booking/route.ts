import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import crypto from "crypto";
import { db } from "@/lib/db";
import { calculateRoomPrice, validateCoupon, checkEarlyBirdCampaign, type CouponResult } from "@/lib/pricing";
import { generateRef } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";
import { getSetting, getFeatureFlag } from "@/lib/settings";
import { withRetry } from "@/lib/retry";
import { sendEmailViaHostinger, isHostingerMailConfigured } from "@/lib/email";
import { buildInvoiceData } from "@/lib/invoice";
import { generateInvoicePdf } from "@/lib/invoice-pdf";
import { getPaidAmount, refundViaRazorpay } from "@/lib/cancellation";

// CRITICAL: force-dynamic — guest bookings must never be statically cached.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const DarshanSlotEnum = z.enum(["NIRMALYA", "USHA", "DEEPARADHANA"]);
const PaymentMethodEnum = z.enum(["RAZORPAY_FULL", "RAZORPAY_ADVANCE", "RAZORPAY", "UPI", "CARD", "COD"]);

const MAX_NIGHTS = 30; // sanity cap - a longer stay is negotiated offline
// Rounding tolerance for the cumulative payment-amount check. Per-unit
// rounding (advance = 20% per room, coupon split per room) can differ from
// the single order total by ~₹1 per unit; ₹2/unit + ₹2 base is generous
// but keeps the check tight against real underpayment attacks.
const AMOUNT_TOLERANCE_BASE = 2;
const AMOUNT_TOLERANCE_PER_UNIT = 2;
const AMOUNT_TOLERANCE_MAX = 50;

const CreateGuestBookingSchema = z.object({
  roomSlug: z.string().min(1).max(200),
  guestName: z.string().min(1).max(200),
  guestPhone: z.string().min(1).max(30),
  guestEmail: z.string().email().optional(),
  // Invoice-specific guest fields (optional - used on tax invoice PDF)
  guestGSTIN: z.string().max(15).optional(),
  guestAddress: z.string().max(500).optional(),
  arrivalTime: z.string().max(20).optional(),   // e.g. "08:32 pm"
  departureTime: z.string().max(20).optional(),  // e.g. "09:30 am"
  checkIn: z.string().min(1),
  checkOut: z.string().min(1),
  guests: z.coerce.number().int().min(1).max(20).default(2),
  couponCode: z.string().max(50).optional(),
  // Multi-room carts validate the coupon against the CART TOTAL, not the
  // per-unit amount. The client sends that base so the minBooking gate
  // doesn't wrongly reject a valid coupon on a cheaper room. The DISCOUNT
  // itself is always recomputed server-side on the real unit amount, so
  // this value cannot inflate the discount.
  couponContextAmount: z.coerce.number().min(0).optional(),
  darshanSlot: DarshanSlotEnum.optional(),
  paymentMethod: PaymentMethodEnum.default("RAZORPAY_ADVANCE"),
  advanceAmount: z.coerce.number().min(0).optional(), // DEPRECATED - server computes the advance
  paymentId: z.string().max(200).optional(),
  // Multi-room grouping - set by the frontend when a customer books
  // multiple room types in one reservation. All bookings of the same
  // reservation share this parentReference so admin can group them.
  parentReference: z.string().max(50).optional(),
  isMultiRoom: z.boolean().optional(),
});

/* =====================================================================
 *  Helpers: UTC-normalised dates
 *
 *  Stay dates are "YYYY-MM-DD" strings. `new Date("2026-12-01")` parses
 *  as UTC midnight, but the old code called setHours(0,0,0,0) (LOCAL
 *  midnight) + setDate() arithmetic - on any non-UTC server (e.g. a VPS
 *  with TZ=Asia/Kolkata) that shifted keys by 5.5h and made availability
 *  lookups MISS rows. All date keys are now UTC midnights, matching the
 *  rows already stored on the (UTC) production server.
 * ===================================================================== */
function parseStayDate(s: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return new Date(`${s}T00:00:00.000Z`);
  }
  const d = new Date(s);
  if (isNaN(d.getTime())) return d; // caller validates
  d.setUTCHours(0, 0, 0, 0);
  return d;
}
function addDays(d: Date, i: number): Date {
  return new Date(d.getTime() + i * 24 * 60 * 60 * 1000);
}
function todayUTC(): Date {
  const t = new Date();
  t.setUTCHours(0, 0, 0, 0);
  return t;
}

/* =====================================================================
 *  Helpers: atomic coupon slot reservation
 *
 *  The coupon usage slot is reserved BEFORE the booking transaction and
 *  released again if the booking fails - otherwise a sold-out room would
 *  permanently burn the coupon's usage count (and the guest's one use).
 * ===================================================================== */
async function reserveCouponSlot(code: string): Promise<boolean> {
  const upperCode = code.toUpperCase();
  const coupon = await db.coupon.findUnique({ where: { code: upperCode } });
  if (!coupon) return false;
  if (coupon.usageLimit <= 0) {
    // unlimited - just increment (count tracking)
    await db.coupon.update({
      where: { code: upperCode },
      data: { usedCount: { increment: 1 } },
    }).catch(() => {});
    return true;
  }
  const result = await db.coupon.updateMany({
    where: { code: upperCode, usedCount: { lt: coupon.usageLimit } },
    data: { usedCount: { increment: 1 } },
  });
  return result.count > 0;
}
async function releaseCouponSlot(code: string | null | undefined): Promise<void> {
  if (!code) return;
  await db.coupon.update({
    where: { code: code.toUpperCase() },
    data: { usedCount: { decrement: 1 } },
  }).catch(() => {});
}

/** Safely parse the request body as JSON (a non-JSON body must 400, not 500). */
async function safeJsonBody(req: NextRequest): Promise<any | null> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

/**
 * POST /api/guest-booking
 * Full guest booking flow:
 * 1. Validates input + dates + room capacity
 * 2. Calculates dynamic price server-side (authoritative)
 * 3. Applies early-bird + coupon (atomically reserved)
 * 4. Verifies the Razorpay payment: captured, INR, and the AMOUNT must
 *    cover this booking cumulatively with all other bookings already
 *    created against the same paymentId (multi-room carts share one
 *    payment). This closes the "pay ₹1 for a ₹10,000 stay" bypass.
 * 5. Creates booking + blocks availability in ONE atomic transaction
 *    (conditional decrement - availability can never go negative)
 * 6. On failure after payment: auto-refunds the unused portion
 * 7. Broadcasts BLOCK to channels, CRM upsert, reminders, confirmation
 */
export async function POST(req: NextRequest) {
  // Rate limit: max 5 booking attempts per minute per IP (prevents spam)
  const rl = await rateLimit(req, { window: 60, max: 5, key: "guest-booking" });
  if (!rl.ok) {
    return NextResponse.json(
      { error: "Too many booking attempts. Please try again in a minute." },
      { status: 429 }
    );
  }

  const body = await safeJsonBody(req);
  if (!body) {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = CreateGuestBookingSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const {
    roomSlug, guestName, guestPhone, guestEmail,
    guestGSTIN, guestAddress, arrivalTime, departureTime,
    checkIn, checkOut, guests = 2, couponCode, couponContextAmount,
    darshanSlot, paymentMethod = "RAZORPAY_ADVANCE",
    paymentId: clientPaymentId,
    // Multi-room grouping (optional) - all bookings of the same reservation
    // share this parent reference so the admin can group them in the grid.
    parentReference, isMultiRoom = false,
  } = parsed.data;

  // ── 0. Feature-flag enforcement ─────────────────────────────────────
  // AUDIT FIX (R4 — decorative toggles): the admin's ONLINE_BOOKING /
  // RAZORPAY_PAYMENTS / CASH_ON_DELIVERY switches were never checked here —
  // flipping them in /admin/system changed nothing for guests. They now
  // gate the flow for real. (All three default ON, so a fresh install or a
  // DB outage preserves today's guest-facing behaviour.)
  const [onlineBookingEnabled, razorpayEnabled, codEnabled] = await Promise.all([
    getFeatureFlag("ONLINE_BOOKING"),
    getFeatureFlag("RAZORPAY_PAYMENTS"),
    getFeatureFlag("CASH_ON_DELIVERY"),
  ]);
  if (!onlineBookingEnabled) {
    return NextResponse.json(
      { error: "Online booking is temporarily unavailable. Please contact us at +91-90908 20208 to book by phone." },
      { status: 503 },
    );
  }
  if (paymentMethod !== "COD" && !razorpayEnabled) {
    return NextResponse.json(
      { error: "Online payments are temporarily unavailable. Please choose Pay at Hotel or call +91-90908 20208." },
      { status: 503 },
    );
  }
  if (paymentMethod === "COD" && !codEnabled) {
    return NextResponse.json(
      { error: "Pay at Hotel is currently unavailable for new bookings. Please pay online or call +91-90908 20208." },
      { status: 400 },
    );
  }

  // ── 1. Room + date validation (fail fast, BEFORE touching payments) ──
  const room = await db.room.findUnique({ where: { slug: roomSlug } });
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  // AUDIT FIX (R4): a deactivated room (renovation / delisted) was still
  // bookable through a direct API call — /api/rooms filters active rooms,
  // but this endpoint never did. Guests must not be able to pay for a room
  // the hotel has taken off sale.
  if (!room.active) {
    return NextResponse.json(
      { error: "This room is currently unavailable for booking. Please choose another room or contact us." },
      { status: 404 },
    );
  }

  const ci = parseStayDate(checkIn);
  const co = parseStayDate(checkOut);
  if (isNaN(ci.getTime()) || isNaN(co.getTime())) {
    return NextResponse.json({ error: "Invalid check-in/check-out date" }, { status: 400 });
  }
  if (co <= ci) return NextResponse.json({ error: "Check-out must be after check-in" }, { status: 400 });
  if (ci < todayUTC()) {
    return NextResponse.json({ error: "Check-in date cannot be in the past" }, { status: 400 });
  }
  const nights = Math.round((co.getTime() - ci.getTime()) / (1000 * 60 * 60 * 24));
  if (nights > MAX_NIGHTS) {
    return NextResponse.json(
      { error: `Online bookings are limited to ${MAX_NIGHTS} nights. For longer stays please contact us directly.` },
      { status: 400 }
    );
  }
  if (guests > room.capacity) {
    return NextResponse.json(
      { error: `${room.name} accommodates up to ${room.capacity} guests. Please book an additional room.` },
      { status: 400 }
    );
  }

  // ── 2. Dynamic price (server-authoritative) ──────────────────────────
  const pricing = await calculateRoomPrice(roomSlug, ci, co);
  let finalAmount = pricing.totalPrice;

  // ── 3a. Early-bird discount ──────────────────────────────────────────
  const earlyBird = await checkEarlyBirdCampaign(ci);
  let earlyBirdDiscount = 0;
  if (earlyBird.active) {
    earlyBirdDiscount = Math.round((finalAmount * earlyBird.discountPercent) / 100);
    finalAmount -= earlyBirdDiscount;
  }

  // ── 3b. Coupon ──────────────────────────────────────────────────────
  // AUDIT FIXES (2026-12):
  //  (a) GATE BYPASS: the minBooking gate used to re-validate against a
  //      CLIENT-SUPPLIED couponContextAmount — anyone could send 999999 and
  //      unlock a min-spend coupon on a cheap room. The cart context is now
  //      computed SERVER-SIDE from the sibling bookings that share this
  //      payment (multi-room carts call this endpoint once per unit) or the
  //      same parentReference, plus this unit's amount.
  //  (b) DISCOUNT MULTIPLICATION: FLAT coupons (and PERCENTAGE maxDiscount
  //      caps) used to apply IN FULL to EVERY unit of a multi-room cart
  //      (₹500-off × 3 units = ₹1,500 off). The coupon value/cap is now
  //      distributed across the units sharing one payment: each unit gets
  //      its share, the total never exceeds the coupon's value/cap, and
  //      the usage slot is reserved ONCE per cart.
  let couponDiscount = 0;
  let couponResult: CouponResult | null = null;
  let couponReserved = false;
  let couponSkippedReason: string | null = null;
  if (couponCode) {
    const upperCode = couponCode.toUpperCase();

    // Server-side cart context: what has this guest already booked as part
    // of the same reservation (same paymentId, else same parentReference)?
    // AUDIT FIX (R4 — context hijack): parentReference is a GUESSABLE
    // client string (`GD-` + timestamp). Anyone could pass another guest's
    // recent parentReference and count THAT cart toward their own coupon
    // min-spend gate. Siblings now must ALSO match this booking's
    // guestPhone AND have been created within the last 2 hours (a cart
    // never spans longer), so only this guest's own in-flight units count.
    let siblingAmountSum = 0;
    let couponAlreadyApplied = 0; // discount consumed by earlier units
    let couponUsedInCart = false;
    try {
      const linkConditions: any[] = [];
      if (clientPaymentId) linkConditions.push({ notes: { contains: clientPaymentId } });
      if (parentReference) linkConditions.push({ notes: { contains: `"parentReference":"${parentReference}"` } });
      if (linkConditions.length > 0) {
        const siblings = await db.booking.findMany({
          where: {
            status: { not: "CANCELLED" },
            guestPhone,
            createdAt: { gte: new Date(Date.now() - 2 * 60 * 60 * 1000) },
            OR: linkConditions,
          },
          select: { amount: true, notes: true },
          take: 20,
        });
        for (const s of siblings) {
          try {
            const n = JSON.parse(s.notes || "{}");
            siblingAmountSum += s.amount || 0;
            if (String(n?.coupon?.code || "").toUpperCase() === upperCode) {
              couponUsedInCart = true;
              couponAlreadyApplied += n.coupon.discount || 0;
            }
          } catch {
            // non-JSON notes (channel/walk-in) — still counts toward the cart
            siblingAmountSum += s.amount || 0;
          }
        }
      }
    } catch {
      // context lookup failed — fall back to strict unit-only validation
    }
    const cartContextAmount = finalAmount + siblingAmountSum;

    couponResult = await validateCoupon(couponCode, cartContextAmount);
    if (couponResult.valid) {
      // Distribute the coupon value/cap across the units of this cart.
      const couponType = couponResult.coupon?.type;
      const couponValue = couponResult.coupon?.value || 0;
      const maxDiscount = couponResult.coupon?.type === "PERCENTAGE"
        ? (await db.coupon.findUnique({ where: { code: upperCode } }))?.maxDiscount
        : null;
      let unitShare: number;
      if (couponType === "FLAT") {
        unitShare = Math.min(couponValue - couponAlreadyApplied, finalAmount);
      } else {
        const uncapped = Math.round((finalAmount * couponValue) / 100);
        const capped = maxDiscount ? Math.max(0, maxDiscount - couponAlreadyApplied) : Infinity;
        unitShare = Math.min(uncapped, capped, finalAmount);
      }
      unitShare = Math.max(0, unitShare);

      if (unitShare <= 0 && couponUsedInCart) {
        // Earlier units of this cart already consumed the whole coupon.
        couponResult = null;
        couponSkippedReason = "Coupon already applied to another room in this reservation";
      } else if (couponUsedInCart) {
        // Continuation unit: discount share applies, but the usage slot was
        // already reserved by the first unit — don't burn another one.
        couponDiscount = unitShare;
      } else {
        couponReserved = await reserveCouponSlot(couponCode);
        if (couponReserved) {
          couponDiscount = unitShare;
        } else {
          // Another booking grabbed the last slot seconds ago. Book WITHOUT
          // the discount rather than hard-failing the whole reservation.
          couponResult = null;
          couponSkippedReason = "Coupon usage limit was just reached - discount not applied";
        }
      }
      if (couponDiscount > 0) finalAmount -= couponDiscount;
    }
  }

  // ── 4. Payment verification (AFTER pricing - needs the real amount) ──
  // The expected payable amount is computed SERVER-SIDE. The client's
  // advanceAmount field is ignored (legacy) - it was never trustworthy.
  const expectedPayable =
    paymentMethod === "RAZORPAY_ADVANCE" ? Math.round(finalAmount * 0.2) : finalAmount;

  let bookingStatus: "CONFIRMED" | "PENDING" = "CONFIRMED";
  let verifiedPaymentId: string | null = null;
  let paymentRemainingINR = 0; // what's left on this payment for new bookings
  let demoPayment = false;

  if (paymentMethod !== "COD") {
    if (!clientPaymentId) {
      if (couponReserved) await releaseCouponSlot(couponCode);
      return NextResponse.json(
        { error: `paymentId required for ${paymentMethod} payments` },
        { status: 400 }
      );
    }
    const keyId = await getSetting("RAZORPAY_KEY_ID");
    const keySecret = await getSetting("RAZORPAY_KEY_SECRET");
    if (keyId && keySecret) {
      try {
        const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
        const verifyRes = await withRetry(
          () => fetch(`https://api.razorpay.com/v1/payments/${clientPaymentId}`, {
            headers: { Authorization: `Basic ${auth}` },
          }),
          { maxRetries: 2, circuitBreakerKey: "razorpay" },
        );
        if (!verifyRes.ok) {
          if (couponReserved) await releaseCouponSlot(couponCode);
          return NextResponse.json(
            { error: "Payment verification failed - invalid paymentId" },
            { status: 400 }
          );
        }
        const payment = await verifyRes.json();
        if (payment.status !== "captured") {
          if (couponReserved) await releaseCouponSlot(couponCode);
          return NextResponse.json(
            { error: `Payment not captured (status: ${payment.status})` },
            { status: 400 }
          );
        }
        if (payment.currency && payment.currency !== "INR") {
          if (couponReserved) await releaseCouponSlot(couponCode);
          return NextResponse.json(
            { error: `Payment currency must be INR (got ${payment.currency})` },
            { status: 400 }
          );
        }

        const paidINR = (payment.amount || 0) / 100;
        const refundedINR = (payment.amount_refunded || 0) / 100;
        paymentRemainingINR = paidINR - refundedINR;
        verifiedPaymentId = clientPaymentId;

        // SECURITY: the payment must actually cover this booking, together
        // with every non-cancelled booking already created against the
        // same paymentId (multi-room carts create one booking per room
        // unit from a single payment).
        const { ok: amountOk, existingSum, unitCount, message: amountMsg } =
          await checkCumulativePayment(verifiedPaymentId, expectedPayable, paymentRemainingINR);
        if (!amountOk) {
          if (couponReserved) await releaseCouponSlot(couponCode);
          return NextResponse.json({ error: amountMsg }, { status: 400 });
        }
        void existingSum; void unitCount; // used inside the tx re-check
      } catch {
        if (couponReserved) await releaseCouponSlot(couponCode);
        return NextResponse.json(
          { error: "Payment verification failed" },
          { status: 500 }
        );
      }
    } else {
      // AUDIT FIX (fail-open demo): missing Razorpay keys used to mean
      // "accept any client paymentId as paid" — a settings/decryption
      // regression silently made every online booking FREE. Demo
      // acceptance now requires an EXPLICIT opt-in flag.
      const demoAllowed =
        process.env.DEMO_PAYMENTS === "1" ||
        (await getSetting("DEMO_PAYMENTS")) === "1";
      if (!demoAllowed) {
        if (couponReserved) await releaseCouponSlot(couponCode);
        return NextResponse.json(
          {
            error:
              "Online payments are temporarily unavailable (payment gateway not configured). Please choose Pay at Hotel or contact us at +91-90908 20208.",
          },
          { status: 503 },
        );
      }
      verifiedPaymentId = clientPaymentId;
      demoPayment = true;
      console.warn(
        "[guest-booking] DEMO MODE (explicitly enabled): accepting paymentId without verification",
      );
    }
  } else {
    // COD - booking starts PENDING, staff confirms on check-in.
    bookingStatus = "PENDING";
  }

  // ── 5. ATOMIC: create booking + block availability ───────────────────
  // Conditional decrement (`available > 0`) inside a transaction means
  // availability can never go negative, even when two guests race for the
  // last room. A Postgres advisory lock on the paymentId serialises
  // double-submits of the same payment.
  const ref = generateRef("GD");
  const serverAdvance =
    paymentMethod === "RAZORPAY_ADVANCE" ? Math.round(finalAmount * 0.2) : null;

  let booking;
  try {
    booking = await db.$transaction(
      async (tx) => {
        if (verifiedPaymentId && !demoPayment) {
          // Serialise concurrent bookings sharing this payment (double-click
          // protection) and re-check the cumulative amount inside the lock.
          try {
            // Postgres-only (Neon/production). On SQLite (local dev) this
            // throws and is skipped - the cumulative re-check below still
            // runs, just with a tiny race window.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${verifiedPaymentId}))`;
          } catch {
            // not on Postgres - continue without the lock
          }
          const existingRows = await tx.booking.findMany({
            where: { notes: { contains: verifiedPaymentId }, status: { not: "CANCELLED" } },
            select: { paymentMethod: true, advanceAmount: true, advancePaid: true, amount: true },
          });
          const existingSum = existingRows.reduce((s, b) => s + getPaidAmount(b), 0);
          const tolerance = Math.min(
            AMOUNT_TOLERANCE_MAX,
            AMOUNT_TOLERANCE_BASE + AMOUNT_TOLERANCE_PER_UNIT * (existingRows.length + 1),
          );
          if (existingSum + expectedPayable > paymentRemainingINR + tolerance) {
            throw new Error(
              `PAYMENT_AMOUNT_MISMATCH: paid ₹${paymentRemainingINR} total, already allocated ₹${existingSum}, this booking needs ₹${expectedPayable}`,
            );
          }
        }

        // Ensure availability rows exist for every night (missing row =
        // never booked = fully available). skipDuplicates handles races.
        const stayDates = Array.from({ length: nights }, (_, i) => addDays(ci, i));
        await tx.availability.createMany({
          data: stayDates.map((d) => ({
            roomId: room.id,
            date: d,
            available: room.totalUnits,
          })),
          skipDuplicates: true,
        });

        // Conditional decrement - the core overbooking guard.
        for (const d of stayDates) {
          const result = await tx.availability.updateMany({
            where: { roomId: room.id, date: d, available: { gt: 0 } },
            data: { available: { decrement: 1 }, lockedBy: ref },
          });
          if (result.count === 0) {
            const err = new Error("ROOM_SOLD_OUT") as Error & { soldOutDate?: Date };
            err.soldOutDate = d;
            throw err;
          }
        }

        return await tx.booking.create({
          data: {
            reference: ref,
            roomId: room.id,
            guestName, guestPhone, guestEmail: guestEmail || null,
            guestGSTIN: guestGSTIN || null,
            guestAddress: guestAddress || null,
            arrivalTime: arrivalTime || null,
            departureTime: departureTime || null,
            paymentMethod,
            advanceAmount: serverAdvance,
            advancePaid: paymentMethod === "RAZORPAY_FULL" || paymentMethod === "RAZORPAY_ADVANCE",
            checkIn: ci, checkOut: co,
            nights, guests,
            amount: finalAmount,
            source: "DIRECT",
            status: bookingStatus,
            notes: JSON.stringify({
              basePrice: pricing.totalPrice,
              earlyBird: { active: earlyBird.active, discount: earlyBirdDiscount, campaign: earlyBird.campaignName },
              // Record the coupon whenever a discount was actually applied —
              // INCLUDING continuation units of a multi-room cart (their
              // share matters: later units read it to compute what's left
              // of the coupon value/cap).
              coupon: couponDiscount > 0
                ? { code: couponCode, discount: couponDiscount }
                : null,
              couponSkipped: couponSkippedReason,
              darshanSlot: darshanSlot || null,
              paymentId: verifiedPaymentId, // real verified paymentId
              demoPayment, // true when accepted without server-side verification (no keys configured)
              serverAdvance, // advance actually charged (server-computed)
              pricingBreakdown: pricing.breakdown.map(b => ({ date: "", base: b.basePrice, final: b.finalPrice, rules: b.appliedRules })),
              parentReference: parentReference || null,
              isMultiRoom,
              roomCount: 1, // each Booking row = 1 room unit
            }),
          },
        });
      },
      { timeout: 20000 },
    );
  } catch (err: any) {
    // Booking failed - release the coupon slot we reserved.
    if (couponReserved) await releaseCouponSlot(couponCode);

    // If the guest already PAID and no booking was created, refund the
    // unused portion of the payment automatically (single-room: the full
    // amount; multi-room: what's left after the rooms that DID book).
    const refundInfo = await autoRefundUnusedPayment(
      verifiedPaymentId,
      demoPayment,
      paymentRemainingINR,
    );

    if (err?.message === "ROOM_SOLD_OUT" || err?.soldOutDate) {
      const soldOutDate = err.soldOutDate instanceof Date ? err.soldOutDate : new Date();
      // Auto-join waitlist
      const wl = await db.waitingList.create({
        data: {
          roomSlug, checkIn: ci, checkOut: co,
          guestName, guestPhone, guestEmail: guestEmail || null,
          guests,
        },
      }).catch(() => null);
      return NextResponse.json({
        error: "ROOM_SOLD_OUT",
        soldOutDate: soldOutDate.toISOString(),
        waitlistId: wl?.id || null,
        message: `Room not available on ${soldOutDate.toLocaleDateString("en-IN")}. You've been added to the waiting list · we'll WhatsApp you if it opens up.`,
        ...(refundInfo ? { refund: refundInfo } : {}),
      }, { status: 409 });
    }
    if (err?.message?.startsWith("PAYMENT_AMOUNT_MISMATCH")) {
      return NextResponse.json(
        { error: err.message.replace("PAYMENT_AMOUNT_MISMATCH: ", "Payment amount mismatch - ") },
        { status: 400 }
      );
    }
    console.error("[guest-booking] transaction failed:", err?.message || err);
    return NextResponse.json(
      {
        error: "Booking could not be completed. If you were charged, the amount will be refunded automatically.",
        ...(refundInfo ? { refund: refundInfo } : {}),
      },
      { status: 500 }
    );
  }

  // ── 6. BROADCAST TO ALL CHANNELS ─────────────────────────────────────
  const channels = await db.channelPartner.findMany({ where: { connected: true } });
  for (const ch of channels) {
    await db.syncLog.create({
      data: {
        bookingId: booking.id,
        channel: ch.code,
        action: "BLOCK",
        status: "SUCCESS",
        message: `Direct website booking ${ref} · room ${room.name} blocked for ${guestName}`,
        payload: JSON.stringify({ reference: ref, roomSlug, checkIn: ci, checkOut: co, source: "DIRECT" }),
      },
    }).catch(() => {});
  }

  // ── 7. CREATE/UPDATE CRM CUSTOMER ────────────────────────────────────
  await db.customer.upsert({
    where: { phone: guestPhone },
    create: {
      name: guestName, phone: guestPhone, email: guestEmail,
      totalBookings: 1, totalRevenue: finalAmount,
      loyaltyPoints: Math.floor(finalAmount / 1000),
      tags: "DIRECT_BOOKER",
    },
    update: {
      name: guestName, email: guestEmail,
      totalBookings: { increment: 1 },
      totalRevenue: { increment: finalAmount },
      loyaltyPoints: { increment: Math.floor(finalAmount / 1000) },
    },
  }).catch(() => {});

  // ── 8. SCHEDULE REMINDERS ────────────────────────────────────────────
  const checkInReminder = new Date(ci.getTime() - 24 * 60 * 60 * 1000);
  await db.reminder.create({
    data: {
      type: "CHECK_IN",
      bookingRef: ref,
      guestName, guestPhone,
      message: `Reminder: Your check-in at Guruvayur Dham is tomorrow at 11:30 AM. Reference: ${ref}. Room: ${room.name}. We look forward to welcoming you! 🙏`,
      scheduledFor: checkInReminder,
      channel: "WHATSAPP",
    },
  }).catch(() => {});

  if (darshanSlot) {
    const slotTimes: any = {
      NIRMALYA: { time: "3:00 AM", desc: "Mangala Aarti darshan (most sacred)" },
      USHA: { time: "8:30 AM", desc: "Usha Pooja Darshan" },
      DEEPARADHANA: { time: "6:15 PM", desc: "Deeparadhana (evening aarti)" },
    };
    const slot = slotTimes[darshanSlot];
    if (slot) {
      // AUDIT FIX (R4 — reminders arriving after the event): the old code
      // scheduled every darshan reminder for 10:30 AM on check-in day —
      // useless for the 3:00 AM NIRMALYA darshan (already over) and late
      // for the 8:30 AM USHA pooja. NIRMALYA now reminds the EVENING
      // BEFORE check-in (~18:30 IST); USHA / DEEPARADHANA remind at
      // 06:00 IST on check-in morning. (ci is a UTC midnight.)
      const darshanReminder = darshanSlot === "NIRMALYA"
        ? new Date(ci.getTime() - 11 * 60 * 60 * 1000) // 18:30 IST previous evening
        : new Date(ci.getTime() + 30 * 60 * 1000);     // 06:00 IST check-in morning
      await db.reminder.create({
        data: {
          type: "DARSHAN",
          bookingRef: ref,
          guestName, guestPhone,
          message: `Your preferred darshan: ${slot.desc} at ${slot.time}. Walk to temple gate (2 min) · give yourself 30 min for queue. Reference: ${ref}`,
          scheduledFor: darshanReminder,
          channel: "WHATSAPP",
        },
      }).catch(() => {});
    }
  }

  // AUDIT FIX (R4): this was co + 2h = 07:30 IST — BEFORE the 11:00 AM IST
  // check-out, so the Google-review ask landed while the guest was still
  // in the room. co + 8h = 13:30 IST, a comfortable 2.5h after checkout.
  const reviewTime = new Date(co.getTime() + 8 * 60 * 60 * 1000);
  await db.reviewRequest.create({
    data: {
      bookingRef: ref,
      guestName, guestPhone, guestEmail: guestEmail || null,
    },
  }).catch(() => {});
  await db.reminder.create({
    data: {
      type: "CHECK_OUT",
      bookingRef: ref,
      guestName, guestPhone,
      message: `[REVIEW_REQUEST] Send Google review link to ${guestName} for booking ${ref}`,
      scheduledFor: reviewTime,
      channel: "WHATSAPP",
    },
  }).catch(() => {});

  // ── 9. SEND CONFIRMATION ─────────────────────────────────────────────
  const emailSubject = `Booking Confirmed · ${ref} · Guruvayur Dham, Mathura`;
  const emailBody = await buildBookingConfirmationEmail({
    bookingRef: ref,
    roomName: room.name,
    guestName,
    checkIn: ci,
    checkOut: co,
    nights,
    guests,
    amount: finalAmount,
    couponCode: couponResult?.valid ? couponCode : undefined,
    couponDiscount: couponResult?.valid ? couponDiscount : undefined,
    earlyBirdActive: earlyBird.active,
    earlyBirdDiscount,
    earlyBirdCampaign: earlyBird.campaignName,
    paymentMethod,
  });

  // AUDIT FIX (silent email failures): the EMAIL notification row used to be
  // created AFTER a fire-and-forget send and never updated — a failed send
  // left a permanent QUEUED row and nobody knew. The row is now created
  // BEFORE sending (audit trail), the send runs in after() (so Vercel
  // doesn't freeze the function mid-PDF-generation), and the row is updated
  // to SENT / left QUEUED for the cron retry pass based on the real result.
  let emailNotificationId: string | null = null;
  if (guestEmail) {
    const row = await db.notification
      .create({
        data: {
          type: "EMAIL",
          recipient: guestEmail,
          subject: emailSubject,
          body: emailBody,
          status: "QUEUED",
          relatedRef: ref,
        },
      })
      .catch(() => null);
    emailNotificationId = row?.id || null;
  }

  after(async () => {
    try {
      const guestEmailSent = await sendBookingConfirmationEmail(
        guestEmail || "",
        emailSubject,
        emailBody,
        ref,
        booking.id,
      );
      if (emailNotificationId) {
        await db.notification
          .update({
            where: { id: emailNotificationId },
            data: guestEmailSent
              ? { status: "SENT", sentAt: new Date() }
              : { status: "QUEUED" }, // stays QUEUED → cron retries within 24h
          })
          .catch(() => {});
      }
    } catch (e: any) {
      console.error("[guest-booking] confirmation email failed:", e?.message || e);
    }
  });

  const whatsappMessage = buildBookingWhatsAppMessage({
    guestName, bookingRef: ref, roomName: room.name,
    checkIn: ci, checkOut: co, amount: finalAmount,
  });

  // AUDIT FIX (R3 blocking send): this used to AWAIT the Meta Graph API
  // call before responding — a slow/hanging WhatsApp API stalled the
  // booking response for up to minutes (spinner → guest retries →
  // double-payment attempts). The send + its notification row now run in
  // after() (like the email), with a hard 15s timeout, and the API response
  // no longer claims WhatsApp delivery it can't guarantee.
  after(async () => {
    try {
      const whatsappSent = await sendRealWhatsApp(guestPhone, whatsappMessage);
      await db.notification.create({
        data: {
          type: "WHATSAPP",
          recipient: guestPhone,
          subject: emailSubject,
          body: whatsappMessage,
          status: whatsappSent ? "SENT" : "QUEUED",
          sentAt: whatsappSent ? new Date() : null,
          relatedRef: ref,
        },
      }).catch(() => {});
    } catch (e: any) {
      console.error("[guest-booking] WhatsApp confirmation failed:", e?.message || e);
    }
  });

  // (The EMAIL notification row was already created above, before the
  // after() send, so its status reflects the real delivery result.)

  // ── 10. BROADCAST REAL-TIME EVENT ────────────────────────────────────
  fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event: "booking:new",
      data: {
        reference: ref,
        guestName,
        roomName: room.name,
        roomSlug,
        checkIn: ci,
        checkOut: co,
        amount: finalAmount,
        source: "DIRECT",
        timestamp: new Date().toISOString(),
      },
    }),
  }).catch(() => {}); // silent fail if realtime service is down

  return NextResponse.json({
    booking: { ...booking, reference: ref },
    pricing: {
      baseTotal: pricing.breakdown.reduce((s, b) => s + b.basePrice, 0),
      dynamicTotal: pricing.totalPrice,
      earlyBird: { active: earlyBird.active, discount: earlyBirdDiscount, campaign: earlyBird.campaignName },
      coupon: couponResult?.valid ? { code: couponCode, discount: couponDiscount } : null,
      finalAmount,
      breakdown: pricing.breakdown,
    },
    payment: {
      method: paymentMethod,
      paymentId: verifiedPaymentId, // the real verified paymentId (was: random fake)
      status: demoPayment ? "DEMO" : bookingStatus === "PENDING" ? "PENDING" : "CAPTURED",
      demo: demoPayment,
      advanceAmount: serverAdvance, // what was actually charged for this unit
      balanceAtHotel:
        paymentMethod === "RAZORPAY_ADVANCE" ? finalAmount - (serverAdvance || 0) : 0,
    },
    syncResults: {
      channelsSynced: channels.length,
    },
    reminders: {
      checkIn: true,
      darshan: !!darshanSlot,
      reviewRequest: true,
    },
    ...(couponSkippedReason ? { warning: couponSkippedReason } : {}),
    message: `Booking confirmed! Reference ${ref}. Amount ₹${finalAmount}. Synced to all ${channels.length} channels. Confirmation email${guestEmail ? " with invoice attached" : " (hotel copy)"} and WhatsApp message are on their way.`,
  });
}

/* =====================================================================
 *  Payment amount helpers
 * ===================================================================== */

/**
 * Cumulative payment-amount check (outside the transaction - first pass).
 *
 * A multi-room cart creates ONE Razorpay payment for the whole cart, then
 * calls this endpoint once per room unit with the same paymentId. So the
 * check is: sum(payable of existing non-cancelled bookings with this
 * paymentId) + this booking's payable  ≤  remaining payment balance
 * (+ small rounding tolerance).
 */
async function checkCumulativePayment(
  paymentId: string,
  expectedPayable: number,
  paymentRemainingINR: number,
): Promise<{ ok: boolean; existingSum: number; unitCount: number; message?: string }> {
  const existingRows = await db.booking.findMany({
    where: { notes: { contains: paymentId }, status: { not: "CANCELLED" } },
    select: { paymentMethod: true, advanceAmount: true, advancePaid: true, amount: true },
  });
  const existingSum = existingRows.reduce((s, b) => s + getPaidAmount(b), 0);
  const tolerance = Math.min(
    AMOUNT_TOLERANCE_MAX,
    AMOUNT_TOLERANCE_BASE + AMOUNT_TOLERANCE_PER_UNIT * (existingRows.length + 1),
  );
  if (existingSum + expectedPayable > paymentRemainingINR + tolerance) {
    return {
      ok: false,
      existingSum,
      unitCount: existingRows.length,
      message: `Payment amount mismatch: ₹${paymentRemainingINR} was paid, but ₹${existingSum + expectedPayable} is required for this booking${existingRows.length ? " (including rooms already booked with this payment)" : ""}. If you were charged, the amount will be refunded.`,
    };
  }
  return { ok: true, existingSum, unitCount: existingRows.length };
}

/**
 * When a booking fails AFTER the guest has paid (e.g. the room sold out in
 * the seconds between checkout and booking creation), refund the unused
 * portion of the payment automatically. Returns refund info for the API
 * response, or null when there is nothing to refund.
 */
async function autoRefundUnusedPayment(
  verifiedPaymentId: string | null,
  demoPayment: boolean,
  paymentRemainingINR: number,
): Promise<{ status: string; amount: number; refundId?: string; error?: string } | null> {
  if (!verifiedPaymentId || demoPayment || paymentRemainingINR <= 0) return null;
  try {
    // How much of this payment is already allocated to live bookings?
    const existingRows = await db.booking.findMany({
      where: { notes: { contains: verifiedPaymentId }, status: { not: "CANCELLED" } },
      select: { paymentMethod: true, advanceAmount: true, advancePaid: true, amount: true },
    });
    const allocated = existingRows.reduce((s, b) => s + getPaidAmount(b), 0);
    const unused = Math.max(0, Math.round(paymentRemainingINR - allocated));
    if (unused <= 0) return null;

    const r = await refundViaRazorpay(verifiedPaymentId, unused);
    console.warn(
      `[guest-booking] booking failed after payment - auto-refund ₹${unused} of ${verifiedPaymentId}: ${r.ok ? "OK" : r.error}`,
    );
    return {
      status: r.ok ? "REFUNDED" : r.skipped === "not-configured" ? "SKIPPED_NO_KEYS" : "MANUAL_ACTION_REQUIRED",
      amount: unused,
      refundId: r.refundId,
      error: r.error,
    };
  } catch (e: any) {
    console.error("[guest-booking] auto-refund failed:", e?.message || e);
    return { status: "MANUAL_ACTION_REQUIRED", amount: 0, error: e?.message || String(e) };
  }
}

/* =====================================================================
 *  Booking-confirmation helpers (email + WhatsApp)
 * =====================================================================
 *
 *  These helpers keep the booking flow self-contained: they do not depend
 *  on /api/email/send (which requires a staff session) - instead they
 *  reuse the same encrypted Setting table keys (SMTP_HOST, SMTP_USER,
 *  SMTP_PASS, FROM_EMAIL) and the same `nodemailer + withRetry` pattern as
 *  /api/email/send, so behaviour is identical for admin-triggered and
 *  guest-triggered emails.
 *
 *  Email template: the body is built from the `email.bookingConfirmation`
 *  content block in the CMS (so admins can edit it). The block can use
 *  these placeholders, which are substituted at send time:
 *    {{guestName}} {{bookingRef}} {{roomName}}
 *    {{checkIn}} {{checkOut}} {{nights}} {{guests}}
 *    {{amount}} {{paymentMethod}} {{phone}} {{address}}
 *    {{couponCode}} {{couponDiscount}}
 *    {{earlyBirdActive}} {{earlyBirdDiscount}} {{earlyBirdCampaign}}
 *  If the block is missing, a hardcoded English template is used.
 */

interface BookingEmailContext {
  bookingRef: string;
  roomName: string;
  guestName: string;
  checkIn: Date;
  checkOut: Date;
  nights: number;
  guests: number;
  amount: number;
  couponCode?: string;
  couponDiscount?: number;
  earlyBirdActive?: boolean;
  earlyBirdDiscount?: number;
  earlyBirdCampaign?: string;
  paymentMethod: string;
}

// Mathura-specific address (no Kerala references).
const GD_ADDRESS = "Opposite Mata Pathwari Mandir, Natwar Nagar, Dholi Pyau, Mathura, Uttar Pradesh 281001";
const GD_PHONE = "+91-90908 20208";

const FALLBACK_EMAIL_TEMPLATE = `Namaskaram {{guestName}}!

Your booking at Guruvayur Dham is confirmed.

----------------------------------------------------------
Booking Reference: {{bookingRef}}
Guest Name:        {{guestName}}
Room:              {{roomName}}
Check-in:          {{checkIn}} (11:30 AM)
Check-out:         {{checkOut}} (11:00 AM)
Nights:            {{nights}}
Guests:            {{guests}}
Total Amount:      INR {{amount}}
Payment Method:    {{paymentMethod}}
----------------------------------------------------------

Where to reach us:
  Guruvayur Dham, Mathura
  {{address}}
  Phone / WhatsApp: {{phone}}

Getting here:
  - 2 minutes walk from Mathura Railway Station.
  - 3 km from Shri Krishna Janmabhoomi.
  - Free pickup from Mathura station for stays of 2+ nights - just WhatsApp us your train details.

Darshan assistance:
  - Walk to Mata Pathwari Mandir (next door, 2 min).
  - Krishna Janmabhoomi (3 km), Dwarkadhish Temple (2 km).
  - Vrindavan (Banke Bihari, Prem Mandir) is 15 km - 25 min by auto.
  - We coordinate pooja bookings, darshan slots and local transport at zero commission.

Need help?
  - Reply to this email or WhatsApp {{phone}}.
  - Early check-in / late check-out on request (subject to availability).

We look forward to welcoming you. Jai Shri Krishna!

- Guruvayur Dham Team
   15+ premium rooms · Walk to Mata Pathwari Mandir
   {{phone}}  ·  bookings@guruvayurdham.co.in
`;

/**
 * Build the booking-confirmation email body. Reads the
 * `email.bookingConfirmation` content block from the CMS if present
 * (admins can edit it), else falls back to FALLBACK_EMAIL_TEMPLATE.
 */
async function buildBookingConfirmationEmail(ctx: BookingEmailContext): Promise<string> {
  let template = FALLBACK_EMAIL_TEMPLATE;
  try {
    const block = await db.contentBlock.findUnique({
      where: { key: "email.bookingConfirmation" },
    });
    if (block?.value && block.value.trim().length > 0) {
      template = block.value;
    }
  } catch {
    // DB blip - fall through to hardcoded template.
  }

  const fmtDate = (d: Date) =>
    d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

  const subs: Record<string, string> = {
    guestName: ctx.guestName,
    bookingRef: ctx.bookingRef,
    roomName: ctx.roomName,
    checkIn: fmtDate(ctx.checkIn),
    checkOut: fmtDate(ctx.checkOut),
    nights: String(ctx.nights),
    guests: String(ctx.guests),
    amount: String(ctx.amount),
    paymentMethod: ctx.paymentMethod,
    phone: GD_PHONE,
    address: GD_ADDRESS,
    couponCode: ctx.couponCode || "-",
    couponDiscount: ctx.couponDiscount != null ? String(ctx.couponDiscount) : "0",
    earlyBirdActive: ctx.earlyBirdActive ? "Yes" : "No",
    earlyBirdDiscount: String(ctx.earlyBirdDiscount ?? 0),
    earlyBirdCampaign: ctx.earlyBirdCampaign || "-",
  };

  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => subs[key] ?? "");
}

/**
 * Build the WhatsApp booking-confirmation message (short, SMS-style).
 * Matches the spec's required text verbatim, with runtime substitution.
 */
function buildBookingWhatsAppMessage(opts: {
  guestName: string;
  bookingRef: string;
  roomName: string;
  checkIn: Date;
  checkOut: Date;
  amount: number;
}): string {
  const fmt = (d: Date) =>
    d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
  // Spec message - verbatim per F10 spec, with runtime values substituted.
  return `Namaskaram ${opts.guestName}! Your booking is confirmed. Reference: ${opts.bookingRef}. Room: ${opts.roomName}. Check-in: ${fmt(opts.checkIn)}. Check-out: ${fmt(opts.checkOut)}. Total: ₹${opts.amount}. Guruvayur Dham, Mathura. WhatsApp +91-90908 20208 for any assistance.`;
}

/**
 * Send the booking-confirmation email. Returns TRUE only when the GUEST
 * actually received it (or, when the guest has no email, when the hotel
 * copy went out) — callers use this to set the notification row's status
 * honestly.
 *
 * Tries Hostinger Mail API first (preferred - 1 token + mailbox ID,
 * no SMTP/DKIM/SPF config, no port/TLS confusion). Falls back to
 * nodemailer SMTP if Hostinger Mail isn't configured but SMTP vars are.
 *
 * Reads from the encrypted Setting table (admin Settings UI).
 */
async function sendBookingConfirmationEmail(
  to: string,
  subject: string,
  body: string,
  _bookingRef: string,
  bookingId?: string,
): Promise<boolean> {
  // Hotel notification addresses — every booking confirmation is BCC'd
  // to both so the hotel always receives a copy, even if the guest
  // didn't provide an email (in that case, the email goes ONLY to
  // the hotel addresses).
  const HOTEL_EMAILS = [
    "bookings@guruvayurdham.co.in",
    "guruvayurdham@gmail.com",
  ];

  // If guest has no email, send ONLY to hotel addresses
  const recipients = to ? [to] : [];
  const bccRecipients = HOTEL_EMAILS;

  // ── Generate the invoice PDF to attach (if we have a bookingId) ────
  let pdfAttachment: { filename: string; contentType: string; content: string } | null = null;
  let invoiceNumber = "";
  if (bookingId) {
    try {
      const invoiceData = await buildInvoiceData(bookingId);
      if (invoiceData) {
        invoiceNumber = invoiceData.invoiceNumber;
        const pdfBuffer = await generateInvoicePdf(invoiceData);
        pdfAttachment = {
          filename: `invoice-${invoiceNumber || "GVD"}.pdf`,
          contentType: "application/pdf",
          content: pdfBuffer.toString("base64"),
        };
        db.invoice.update({
          where: { bookingId },
          data: { pdfBase64: pdfBuffer.toString("base64") },
        }).catch(() => {});
      }
    } catch (e: any) {
      console.error("Invoice PDF generation failed:", e?.message || e);
    }
  }

  // AUDIT FIX: the emailed "Download Invoice" button pointed at a route
  // that requires a staff session — every guest click returned 401. The
  // link now carries a signed token (verified by /api/invoice/pdf).
  // AUDIT FIX (R3 fail-open): the token used to fall back to a hardcoded
  // constant secret when NEXTAUTH_SECRET was unset — anyone could then
  // compute valid tokens for every booking. With no secret configured we
  // now OMIT the link entirely (fail closed) instead of signing with a
  // known constant.
  const tokenSecret = process.env.NEXTAUTH_SECRET;
  const invoiceTokenFor = (id: string): string | null =>
    tokenSecret
      ? crypto
          .createHmac("sha256", tokenSecret)
          .update(`invoice:${id}`)
          .digest("hex")
          .slice(0, 32)
      : null;
  const token = bookingId ? invoiceTokenFor(bookingId) : null;
  const downloadLink = token
    ? `https://www.guruvayurdham.co.in/api/invoice/pdf?bookingId=${bookingId}&t=${token}`
    : "";
  const htmlBody = `${escapeHtmlForEmail(body).replace(/\n/g, "<br>")}
${downloadLink ? `<br><br><a href="${downloadLink}" style="display:inline-block;padding:10px 20px;background:#8B0000;color:#fff;text-decoration:none;border-radius:4px;font-weight:bold;">Download Invoice${invoiceNumber ? ` #${invoiceNumber}` : ""} (PDF)</a>` : ""}
<br><br><p style="font-size:11px;color:#666;">The invoice is also attached to this email as a PDF. If you can't see the attachment, click the button above to download it directly.</p>`;

  // ── Path 1: Hostinger Mail API (preferred) ──────────────────────────
  if (await isHostingerMailConfigured()) {
    let guestSent = false;
    // Send to guest (if email provided) with BCC to hotel
    if (recipients.length > 0) {
      try {
        const result = await sendEmailViaHostinger({
          to: recipients,
          bcc: bccRecipients,
          subject,
          text: body + (downloadLink ? `\n\nDownload invoice: ${downloadLink}` : ""),
          html: htmlBody,
          ...(pdfAttachment ? { attachments: [pdfAttachment] } : {}),
        } as any);
        guestSent = result.ok;
        if (!result.ok) console.error("Hostinger Mail send to guest failed:", result.message);
      } catch (e: any) {
        console.error("Hostinger Mail send to guest failed:", e?.message);
      }
    }

    // Always send a separate copy to hotel (in case BCC was filtered)
    let hotelSent = false;
    try {
      const hotelResult = await sendEmailViaHostinger({
        to: HOTEL_EMAILS,
        subject: to ? `[BOOKING COPY] ${subject}` : subject,
        text: body + (downloadLink ? `\n\nDownload invoice: ${downloadLink}` : ""),
        html: htmlBody,
        ...(pdfAttachment ? { attachments: [pdfAttachment] } : {}),
      } as any);
      hotelSent = hotelResult.ok;
      if (!hotelResult.ok) console.error("Hostinger Mail send to hotel failed:", hotelResult.message);
    } catch (e: any) {
      console.error("Hostinger Mail send to hotel failed:", e?.message);
    }
    // Success = the guest received it; when the guest has no email the
    // hotel copy is the only deliverable.
    return recipients.length > 0 ? guestSent : hotelSent;
  }

  // ── Path 2: SMTP via nodemailer (fallback) ──────────────────────────
  const smtpHost = await getSetting("SMTP_HOST");
  const smtpUser = await getSetting("SMTP_USER");
  const smtpPass = await getSetting("SMTP_PASS");
  if (!smtpHost || !smtpUser || !smtpPass) return false; // neither method configured - caller keeps the notification QUEUED

  try {
    const nodemailer = await import("nodemailer" as string).catch(() => null) as any;
    if (!nodemailer) return false;
    const fromEmail = (await getSetting("FROM_EMAIL")) || "bookings@guruvayurdham.co.in";
    const smtpPortStr = await getSetting("SMTP_PORT");
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: parseInt(smtpPortStr || "587"),
      secure: smtpPortStr === "465",
      auth: { user: smtpUser, pass: smtpPass },
    });
    await withRetry(
      () => transporter.sendMail({
        from: `"Guruvayur Dham" <${fromEmail}>`,
        to, subject, text: body,
        html: htmlBody,
        ...(pdfAttachment ? { attachments: [{ filename: pdfAttachment.filename, content: Buffer.from(pdfAttachment.content, "base64") }] } : {}),
      }),
      { maxRetries: 2, circuitBreakerKey: "smtp" },
    );
    return true;
  } catch {
    return false; // caller keeps the notification QUEUED for the cron retry
  }
}

/** HTML-escape helper - kept local to avoid changing the import surface. */
function escapeHtmlForEmail(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Send a real WhatsApp message via the Meta Graph API (Cloud API).
 * Returns true if sent, false if not configured or send failed.
 * Reads WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID from the encrypted
 * Setting table (admin Settings UI) with process.env fallback.
 *
 * Same circuit-breaker key ("whatsapp") as /api/reviews/checkout-funnel and
 * /api/whatsapp/webhook so admin sees one consolidated failure state.
 */
async function sendRealWhatsApp(to: string, message: string): Promise<boolean> {
  const token = await getSetting("WHATSAPP_ACCESS_TOKEN");
  const phoneNumberId = await getSetting("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneNumberId) return false; // not configured - caller queues instead

  const formattedPhone = to.replace(/[^0-9]/g, "");
  if (formattedPhone.length < 10) return false;

  try {
    const res = await withRetry(
      () => fetch(`https://graph.facebook.com/v18.0/${phoneNumberId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: formattedPhone,
          type: "text",
          text: { body: message },
        }),
      }),
      // R3: hard timeout — never let a hung Graph API call stall a booking.
      { maxRetries: 2, circuitBreakerKey: "whatsapp", timeoutMs: 15_000 },
    );
    return res.ok;
  } catch {
    return false;
  }
}
