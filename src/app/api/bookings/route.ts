import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limiter";
import { requireStaff, generateRef } from "@/lib/auth";
import { broadcastToChannels } from "@/lib/channel-sync";
import { calculateRoomPrice } from "@/lib/pricing";
import { processCancellation } from "@/lib/cancellation";

// CRITICAL: force-dynamic — bookings must never be statically cached.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const MAX_NIGHTS = 30;

const CreateBookingSchema = z.object({
  roomSlug: z.string().min(1).max(200),
  guestName: z.string().min(1).max(200),
  guestPhone: z.string().min(1).max(30),
  guestEmail: z.string().email().optional(),
  checkIn: z.string().min(1),
  checkOut: z.string().min(1),
  guests: z.coerce.number().int().min(1).max(20).optional(),
  source: z.string().max(50).default("DIRECT"),
  channelBookingId: z.string().max(200).optional(),
  notes: z.string().optional(),
  paymentMethod: z.enum(["RAZORPAY_FULL", "RAZORPAY_ADVANCE", "COD"]).optional(),
  advanceAmount: z.coerce.number().min(0).optional(),
});

/** Safely parse the request body as JSON (a non-JSON body must 400, not 500). */
async function safeJsonBody(req: NextRequest): Promise<any | null> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

/** Parse a stay date ("YYYY-MM-DD") as UTC midnight - timezone-safe. */
function parseStayDate(s: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00.000Z`);
  const d = new Date(s);
  if (!isNaN(d.getTime())) d.setUTCHours(0, 0, 0, 0);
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

// GET /api/bookings · list all bookings (optional filters: ?status, ?source, ?from, ?to, ?search)
// ?search searches guestName, guestPhone, guestEmail, and reference fields
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const { searchParams } = req.nextUrl;
  const status = searchParams.get("status");
  const source = searchParams.get("source");
  const from = searchParams.get("from");
  const to = searchParams.get("to");
  const search = searchParams.get("search");

  const where: any = {};
  if (status) where.status = status;
  if (source) where.source = source;
  if (from || to) {
    // AUDIT FIX (R3): garbage `from`/`to` values (e.g. ?from=abc) produced
    // Invalid Date objects that crashed Prisma with a 500. Validate first.
    const fromDate = from ? new Date(from) : null;
    const toDate = to ? new Date(to) : null;
    if ((from && isNaN(fromDate!.getTime())) || (to && isNaN(toDate!.getTime()))) {
      return NextResponse.json({ error: "Invalid from/to date - use YYYY-MM-DD" }, { status: 400 });
    }
    where.checkIn = {};
    if (fromDate) where.checkIn.gte = fromDate;
    if (toDate) where.checkIn.lte = toDate;
  }
  // Search filter - matches guest name, phone, email, or booking reference
  if (search) {
    where.OR = [
      { guestName: { contains: search, mode: "insensitive" } },
      { guestPhone: { contains: search } },
      { guestEmail: { contains: search, mode: "insensitive" } },
      { reference: { contains: search, mode: "insensitive" } },
    ];
  }

  const bookings = await db.booking.findMany({
    where,
    include: { room: true },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return NextResponse.json({ bookings });
}

// POST /api/bookings · create a booking from an administrative source
// (staff manual booking, channel manager entry).
//
// SECURITY (this endpoint used to be UNAUTHENTICATED and created CONFIRMED
// bookings with paymentMethod=RAZORPAY_* without any payment - a free-booking
// bypass). It now requires a staff session. Guests use /api/guest-booking
// (with real payment verification); walk-ins use /api/walkin; channel
// simulations use /api/channel-inbox.
export async function POST(req: NextRequest) {
  const { session, error: authError } = await requireStaff(req);
  if (authError) return authError;

  // Rate limit (prevents accidental loops even for authenticated staff).
  const rl = await rateLimit(req, { window: 60, max: 5, key: "bookings-create" });
  if (!rl.ok) return NextResponse.json({ error: "Too many booking attempts. Please wait a minute." }, { status: 429 });

  const body = await safeJsonBody(req);
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });

  const parsed = CreateBookingSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const {
    roomSlug, guestName, guestPhone, guestEmail,
    checkIn, checkOut, guests, source = "DIRECT", channelBookingId, notes,
    paymentMethod, advanceAmount,
  } = parsed.data;

  const room = await db.room.findUnique({ where: { slug: roomSlug } });
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });

  const ci = parseStayDate(checkIn);
  const co = parseStayDate(checkOut);
  if (isNaN(ci.getTime()) || isNaN(co.getTime())) {
    return NextResponse.json({ error: "Invalid check-in/check-out date" }, { status: 400 });
  }
  if (co <= ci) return NextResponse.json({ error: "Check-out must be after check-in" }, { status: 400 });
  const nights = Math.round((co.getTime() - ci.getTime()) / (1000 * 60 * 60 * 24));
  if (nights > MAX_NIGHTS) {
    return NextResponse.json({ error: `Bookings are limited to ${MAX_NIGHTS} nights.` }, { status: 400 });
  }
  if (guests && guests > room.capacity) {
    return NextResponse.json(
      { error: `${room.name} accommodates up to ${room.capacity} guests.` },
      { status: 400 }
    );
  }

  // Dynamic price + channel rate-plan markup.
  const pricing = await calculateRoomPrice(roomSlug, ci, co);
  const ratePlan = await db.ratePlan.findUnique({
    where: { roomId_channelPartner: { roomId: room.id, channelPartner: source } },
  }).catch(() => null);
  const modifier = ratePlan?.priceModifier ?? 1.0;
  const amount = Math.round(pricing.totalPrice * modifier);

  // ===== ATOMIC: booking create + availability block =====
  // Ensures availability rows exist (missing row = fully available), then
  // conditionally decrements each night (available > 0). If any night is
  // sold out, the WHOLE transaction rolls back - no phantom bookings, no
  // negative availability, no manual compensation loops.
  const ref = generateRef("GD");
  let booking;
  try {
    booking = await db.$transaction(
      async (tx) => {
        const stayDates = Array.from({ length: nights }, (_, i) => addDays(ci, i));
        await tx.availability.createMany({
          data: stayDates.map((d) => ({ roomId: room.id, date: d, available: room.totalUnits })),
          skipDuplicates: true,
        });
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
            checkIn: ci, checkOut: co,
            nights, guests: guests || 2,
            amount,
            source,
            channelBookingId: channelBookingId || null,
            notes: notes || JSON.stringify({
              basePrice: pricing.totalPrice,
              channelModifier: modifier,
              createdBy: session?.user?.name || "staff",
              pricingBreakdown: pricing.breakdown.map(b => ({ date: "", base: b.basePrice, final: b.finalPrice, rules: b.appliedRules })),
            }),
            paymentMethod: paymentMethod || null,
            advanceAmount: advanceAmount || null,
            advancePaid: paymentMethod === "RAZORPAY_FULL" || paymentMethod === "RAZORPAY_ADVANCE",
            // Status: CONFIRMED if advance/full payment recorded, PENDING if COD.
            // (Staff-created bookings are offline agreements - no online
            // payment verification applies here.)
            status: paymentMethod === "COD" ? "PENDING" : "CONFIRMED",
          },
        });
      },
      { timeout: 20000 },
    );
  } catch (err: any) {
    if (err?.soldOutDate) {
      return NextResponse.json({
        error: `Room just sold out on ${err.soldOutDate.toDateString()} - please try another date`,
        date: err.soldOutDate.toISOString(),
      }, { status: 409 });
    }
    console.error("[POST /api/bookings] transaction failed:", err?.message || err);
    return NextResponse.json({ error: "Booking failed - please try again" }, { status: 500 });
  }

  // ===== BROADCAST SYNC TO ALL CHANNEL PARTNERS (uses shared helper) =====
  const syncResults = await broadcastToChannels({
    bookingId: booking.id,
    bookingRef: ref,
    roomSlug,
    roomId: room.id,
    checkIn: ci,
    checkOut: co,
    sourceChannel: source,
    action: "BLOCK",
  }).catch(() => []);

  // ===== BROADCAST REALTIME EVENT (booking:new) =====
  try {
    await fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "booking:new",
        data: { reference: ref, guestName, roomSlug, amount, source, checkIn: ci, checkOut: co },
      }),
    });
  } catch {}

  return NextResponse.json({
    booking: {
      ...booking,
      reference: ref,
      amount,
      nights,
    },
    syncResults: {
      totalChannels: syncResults.length,
      success: syncResults.filter(r => r.success).length,
      channels: syncResults.map(r => r.channel),
    },
  });
}

/**
 * DELETE /api/bookings?id=xxx
 *
 * Deletes a booking AND restores room availability (increments available
 * count back for each night that was blocked).
 *
 * If the guest had PAID online (Razorpay full/advance), the paid amount is
 * REFUNDED automatically before deletion (skip with ?refund=0). If the
 * automatic refund fails, an urgent staff notification is created so a
 * human processes it manually - money is never silently retained.
 *
 * AUTH: requires staff session.
 */
export async function DELETE(req: NextRequest) {
  const { session, error } = await requireStaff(req);
  if (error) return error;

  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Booking id required" }, { status: 400 });
  const skipRefund = req.nextUrl.searchParams.get("refund") === "0";

  try {
    // Find the booking (include room for channel sync + refund context)
    const booking = await db.booking.findUnique({
      where: { id },
      include: { room: { select: { slug: true, name: true, totalUnits: true } } },
    });

    if (!booking) {
      return NextResponse.json({ error: "Booking not found" }, { status: 404 });
    }

    // ===== REFUND (only for active paid bookings) =====
    // If the booking was already CANCELLED, the refund was handled by the
    // cancellation flow - don't refund twice.
    let refundResult: any = null;
    // AUDIT FIX (R3 stale-status race): when a concurrent request cancelled
    // this booking between our read and the claim, `booking.status` above is
    // STALE (still CONFIRMED) — the manual restore loop below then ran anyway
    // and incremented availability a SECOND time for nights the concurrent
    // cancellation had already restored. Track the concurrent-cancel outcome
    // explicitly so the manual restore is skipped in that case.
    let cancelledConcurrently = false;
    if (!skipRefund && booking.status !== "CANCELLED") {
      try {
        refundResult = await processCancellation({
          booking,
          reason: "Booking deleted by staff - full refund of amount paid",
          refundMode: "FULL",
          actorName: session?.user?.name,
        });
      } catch (e: any) {
        // AUDIT FIX (race): a concurrent request cancelled it between our
        // read and the cancellation claim. Not an error for DELETE — the
        // refund is already being handled by that request; just delete.
        if (e?.message !== "ALREADY_CANCELLED") throw e;
        refundResult = null;
        cancelledConcurrently = true;
      }
    }

    // ===== RESTORE AVAILABILITY (if not already restored by cancellation) =====
    // AUDIT FIX (double restore): an ALREADY-CANCELLED booking's nights were
    // restored by processCancellation when it was cancelled — the manual
    // loop below used to run anyway and incremented availability a SECOND
    // time, pushing `available` above the physical room count (overbooking).
    // The manual restore now only runs for NON-cancelled bookings.
    let restored = refundResult?.availabilityRestored ?? 0;
    if (!refundResult && !cancelledConcurrently && booking.status !== "CANCELLED") {
      const ci = new Date(booking.checkIn);
      ci.setUTCHours(0, 0, 0, 0);
      const nights = booking.nights || 0;
      const totalUnits = booking.room.totalUnits || 1;
      for (let i = 0; i < nights; i++) {
        const d = addDays(ci, i);
        // Cap at totalUnits — never restore more than physically exists.
        await db.availability.updateMany({
          where: { roomId: booking.roomId, date: d, available: { lt: totalUnits } },
          data: { available: { increment: 1 }, lockedBy: null },
        }).catch(() => {}); // silently skip if availability row doesn't exist
      }
      restored = nights;

      // Broadcast UNBLOCK (only if it wasn't already done by processCancellation)
      await broadcastToChannels({
        bookingId: booking.id,
        bookingRef: booking.reference,
        roomSlug: booking.room.slug,
        roomId: booking.roomId,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        sourceChannel: booking.source,
        action: "UNBLOCK",
      }).catch(() => {});
    }

    // ===== DELETE RELATED RECORDS FIRST (foreign key constraints) =====
    await db.syncLog.deleteMany({ where: { bookingId: id } }).catch(() => {});
    await db.invoice.deleteMany({ where: { bookingId: id } }).catch(() => {});
    await db.reviewRequest.deleteMany({ where: { bookingRef: booking.reference } }).catch(() => {});
    await db.reminder.deleteMany({ where: { bookingRef: booking.reference } }).catch(() => {});

    // ===== DELETE THE BOOKING =====
    await db.booking.delete({ where: { id } });

    // Broadcast realtime event
    try {
      await fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event: "booking:cancelled",
          data: { reference: booking.reference, guestName: booking.guestName },
        }),
      });
    } catch {}

    return NextResponse.json({
      ok: true,
      id: booking.id,
      reference: booking.reference,
      deletedBy: session?.user?.name || null,
      availabilityRestored: restored,
      ...(refundResult
        ? {
            refund: {
              status: refundResult.refundStatus,
              amount: refundResult.refundAmount,
              paidAmount: refundResult.paidAmount,
              refundId: refundResult.refundId,
            },
          }
        : {}),
    });
  } catch (err: any) {
    // Catch ANY error — return proper JSON so the client can display it
    // instead of crashing with "Unexpected end of JSON input"
    console.error("[DELETE /api/bookings] Error:", err?.message || err);
    return NextResponse.json(
      { error: `Delete failed: ${err?.message || "unknown error"}` },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/bookings
 *
 * Updates a booking's status or other fields.
 * body: { id, status?, paymentMethod?, roomNumber?, arrivalTime?, departureTime?, notes? }
 *
 * Status-transition semantics (previously broken):
 *   - → CANCELLED: releases blocked availability on every night, broadcasts
 *     UNBLOCK to channels, and processes the policy refund on the amount
 *     the guest actually paid (advance for 20%-paid bookings). This used
 *     to leave rooms blocked forever.
 *   - CANCELLED → CONFIRMED/PENDING: re-blocks availability (fails with 409
 *     if the room has since sold out).
 *   - CANCELLED → CHECKED_IN/CHECKED_OUT: rejected (nonsensical).
 *
 * AUTH: requires staff session.
 */
const UpdateBookingSchema = z.object({
  id: z.string().min(1),
  // AUDIT FIX (R3): ON_HOLD is a real status (set from the reservation
  // grid's /api/admin/reservations) — bookings put ON_HOLD rendered a blank
  // option in the AdminBookings select and selecting it 400'd. Accept it
  // here too (no availability change: a hold is not a cancellation).
  status: z.enum(["PENDING", "ON_HOLD", "CONFIRMED", "CHECKED_IN", "CHECKED_OUT", "CANCELLED"]).optional(),
  // AUDIT FIX: paymentMethod accepted ANY string (a typo like "RAZORPAY_ADVACE"
  // silently made getPaidAmount() treat an online booking as cash → ₹0
  // refund computation). Restrict to the known set.
  paymentMethod: z.enum(["RAZORPAY_FULL", "RAZORPAY_ADVANCE", "RAZORPAY", "UPI", "CARD", "COD", "CASH"]).optional(),
  roomNumber: z.string().max(50).optional(),
  arrivalTime: z.string().max(50).optional(),
  departureTime: z.string().max(50).optional(),
  guestName: z.string().max(200).optional(),
  guestPhone: z.string().max(30).optional(),
  // AUDIT FIX (R4): guestEmail accepted ANY string ≤200 chars — a typo like
  // "rajesh@@gmail" was stored and then every confirmation/invoice email to
  // that guest silently bounced. Validate the format when a value is set
  // (empty string still allowed to clear the field).
  guestEmail: z
    .string()
    .max(200)
    .optional()
    .refine((v) => !v || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), {
      message: "Invalid email address",
    }),
  notes: z.string().optional(),
});

export async function PATCH(req: NextRequest) {
  const { session, error } = await requireStaff(req);
  if (error) return error;

  const body = await safeJsonBody(req);
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });

  const parsed = UpdateBookingSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  }

  const { id, status: newStatus, ...updates } = parsed.data;
  const updateData: any = {};
  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) updateData[key] = value;
  }
  if (newStatus !== undefined) updateData.status = newStatus;

  if (Object.keys(updateData).length === 0) {
    return NextResponse.json({ error: "No fields to update" }, { status: 400 });
  }

  // Fetch current state to evaluate the transition.
  const existing = await db.booking.findUnique({
    where: { id },
    include: { room: { select: { slug: true, name: true, totalUnits: true } } },
  });
  if (!existing) return NextResponse.json({ error: "Booking not found" }, { status: 404 });

  const oldStatus = existing.status;

  // ── Invalid transitions ────────────────────────────────────────────
  if (oldStatus === "CANCELLED" && (newStatus === "CHECKED_IN" || newStatus === "CHECKED_OUT")) {
    return NextResponse.json(
      { error: "A cancelled booking cannot be checked in/out. Restore it to CONFIRMED first." },
      { status: 400 }
    );
  }

  // ── CANCELLED → active: re-block availability ─────────────────────
  // AUDIT FIX (R4 — non-atomic re-block): the availability re-block used
  // to run in its OWN transaction, with the status update issued
  // separately afterwards. If that update failed (DB blip, concurrent
  // edit), the nights stayed decremented while the booking stayed
  // CANCELLED — and every RETRY decremented AGAIN, double-blocking
  // inventory. The re-block and the update are now ONE transaction:
  // either the booking is restored AND the nights are blocked, or
  // neither happens.
  if (oldStatus === "CANCELLED" && newStatus && newStatus !== "CANCELLED") {
    try {
      const updated = await db.$transaction(
        async (tx) => {
          // AUDIT FIX (R5 — double-restore race): two concurrent restores
          // (double-click / two tabs) both read status=CANCELLED and both
          // re-blocked every night — one booking permanently ate 2 units.
          // Claim the booking inside the transaction with a conditional
          // CANCELLED→RESTORING flip: exactly ONE caller wins; the loser
          // aborts. The final update below overwrites RESTORING with the
          // requested status; any failure rolls the claim back too.
          const claim = await tx.booking.updateMany({
            where: { id, status: "CANCELLED" },
            data: { status: "RESTORING" },
          });
          if (claim.count === 0) {
            throw new Error("ALREADY_RESTORED");
          }
          const ci = new Date(existing.checkIn);
          ci.setUTCHours(0, 0, 0, 0);
          const stayDates = Array.from({ length: existing.nights || 0 }, (_, i) => addDays(ci, i));
          await tx.availability.createMany({
            data: stayDates.map((d) => ({ roomId: existing.roomId, date: d, available: existing.room.totalUnits })),
            skipDuplicates: true,
          });
          for (const d of stayDates) {
            const result = await tx.availability.updateMany({
              where: { roomId: existing.roomId, date: d, available: { gt: 0 } },
              data: { available: { decrement: 1 }, lockedBy: existing.reference },
            });
            if (result.count === 0) {
              const err = new Error("ROOM_SOLD_OUT") as Error & { soldOutDate?: Date };
              err.soldOutDate = d;
              throw err;
            }
          }
          return await tx.booking.update({
            where: { id },
            data: updateData,
            include: { room: true },
          });
        },
        { timeout: 20000 },
      );
      return NextResponse.json({ booking: updated });
    } catch (err: any) {
      if (err?.message === "ALREADY_RESTORED") {
        return NextResponse.json(
          { error: "This booking was just restored by another request. Refresh to see the current state." },
          { status: 409 },
        );
      }
      if (err?.soldOutDate) {
        return NextResponse.json({
          error: `Cannot restore booking: ${existing.room.name} is sold out on ${err.soldOutDate.toDateString()}.`,
        }, { status: 409 });
      }
      console.error("[PATCH /api/bookings] restore failed:", err?.message || err);
      return NextResponse.json({ error: "Failed to restore booking - no changes made" }, { status: 500 });
    }
  }

  // ── → CANCELLED: full cancellation flow (availability + refund) ────
  let cancellation: Awaited<ReturnType<typeof processCancellation>> | null = null;
  if (newStatus === "CANCELLED" && oldStatus !== "CANCELLED") {
    try {
      cancellation = await processCancellation({
        booking: existing,
        reason: `Status changed to CANCELLED by ${session?.user?.name || "staff"} via bookings panel`,
        refundMode: "POLICY",
        actorName: session?.user?.name,
      });
    } catch (e: any) {
      // AUDIT FIX (race): double-click / two tabs both flipped to CANCELLED —
      // the second request must not 500 (and must not double-refund).
      if (e?.message === "ALREADY_CANCELLED") {
        return NextResponse.json(
          { error: "This booking was just cancelled by another request. Refresh to see the current state." },
          { status: 409 },
        );
      }
      throw e;
    }
    // processCancellation already wrote status=CANCELLED + audit note;
    // apply any OTHER requested fields on top.
    const { status: _drop, ...rest } = updateData;
    void _drop;
    if (Object.keys(rest).length === 0) {
      const refreshed = await db.booking.findUnique({ where: { id }, include: { room: true } });
      return NextResponse.json({ booking: refreshed, cancellation });
    }
    const updated = await db.booking.update({
      where: { id },
      data: rest,
      include: { room: true },
    });
    return NextResponse.json({ booking: updated, cancellation });
  }

  // ── Regular update ─────────────────────────────────────────────────
  const updated = await db.booking.update({
    where: { id },
    data: updateData,
    include: { room: true },
  });

  return NextResponse.json({ booking: updated });
}
