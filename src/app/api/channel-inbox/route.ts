import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { generateRef, getUserFromRequest } from "@/lib/auth";
import { broadcastToChannels } from "@/lib/channel-sync";

/**
 * POST /api/channel-inbox
 * Simulates a booking coming IN from a channel partner (Booking.com, MakeMyTrip, etc.)
 * When a channel partner makes a booking, they POST to this endpoint.
 * We then create the booking AND broadcast BLOCK to all OTHER channels.
 *
 * body: {
 *   channelCode: "BOOKING_COM" | "MAKEMYTRIP" | "GOIBIBO" | "AGODA",
 *   channelBookingId: string,
 *   roomSlug: string,
 *   guestName: string,
 *   guestPhone: string,
 *   guestEmail?: string,
 *   checkIn: string,
 *   checkOut: string,
 *   guests: number,
 *   amount: number (already calculated by channel)
 * }
 */
export async function POST(req: NextRequest) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const {
    channelCode, channelBookingId, roomSlug,
    guestName, guestPhone, guestEmail,
    checkIn, checkOut, guests = 2, amount,
  } = body || {};

  // Validate channel
  const channel = await db.channelPartner.findUnique({ where: { code: channelCode } });
  if (!channel || !channel.connected) {
    return NextResponse.json({ error: `Channel ${channelCode} not connected` }, { status: 400 });
  }

  // SECURITY (Phase B C10 fix): Require channel API key.
  // Previously this endpoint had NO auth - anyone could POST fake bookings
  // for any channel. Now requires X-Channel-Key header matching the channel's
  // webhookUrl ?key= param (same mechanism as /api/channel-webhook/[code]).
  // AUDIT FIX (R3): a logged-in staff session (the "Simulate Channel Booking"
  // button in the admin panel) is ALSO accepted — the button used to 401
  // because the browser cannot know the channel key.
  const session = await getUserFromRequest(req).catch(() => null);
  const isStaff = !!session && session.role !== "GUEST";
  const authHeader = req.headers.get("x-channel-key") || req.headers.get("authorization")?.replace("Bearer ", "");
  let expectedKey: string | null = null;
  try {
    expectedKey = new URL(channel.webhookUrl).searchParams.get("key");
  } catch {
    expectedKey = null;
  }
  if (!isStaff && (!expectedKey || !authHeader || authHeader !== expectedKey)) {
    return NextResponse.json(
      { error: "Invalid or missing API key. Configure the channel's webhookUrl with a ?key= param in /admin/channels." },
      { status: 401 }
    );
  }

  // Check for duplicate
  // AUDIT FIX (R3): the duplicate check wasn't scoped by source — a
  // channelBookingId imported from BOOKING_COM made an AGODA booking with
  // the same ID be rejected as "already imported" (cross-channel collision).
  const existing = channelBookingId
    ? await db.booking.findFirst({ where: { channelBookingId, source: channelCode } })
    : null;
  if (existing) {
    return NextResponse.json({
      message: "Booking already imported",
      booking: { reference: existing.reference },
    });
  }

  // AUDIT FIX (R3): no input validation — missing/garbage fields and absurd
  // stay lengths crashed or polluted the DB. Validate like every other
  // booking path.
  if (!roomSlug || !guestName || !guestPhone || !checkIn || !checkOut) {
    return NextResponse.json({ error: "roomSlug, guestName, guestPhone, checkIn, checkOut are required" }, { status: 400 });
  }
  const room = await db.room.findUnique({ where: { slug: roomSlug } });
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });

  // AUDIT FIX (R3 TZ): stay dates are UTC midnights — setHours(0,0,0,0)
  // (server-local) shifted keys −5:30h on an IST server and missed rows.
  const ci = new Date(checkIn);
  const co = new Date(checkOut);
  if (isNaN(ci.getTime()) || isNaN(co.getTime())) {
    return NextResponse.json({ error: "Invalid checkIn/checkOut date" }, { status: 400 });
  }
  ci.setUTCHours(0, 0, 0, 0);
  co.setUTCHours(0, 0, 0, 0);
  if (co <= ci) {
    return NextResponse.json({ error: "Check-out must be after check-in" }, { status: 400 });
  }
  const nights = Math.round((co.getTime() - ci.getTime()) / (1000 * 60 * 60 * 24));
  if (nights > 30) {
    return NextResponse.json({ error: "Stays longer than 30 nights must be entered manually" }, { status: 400 });
  }
  const guestsNum = Math.max(1, Math.min(20, parseInt(String(guests)) || 2));

  const ref = generateRef("GD");
  // AUDIT FIX (R5 — unvalidated amount): a negative/fractional client
  // `amount` was persisted raw. Validate when supplied; the channel-markup
  // fallback stays server-computed.
  if (amount !== undefined && amount !== null && (!Number.isFinite(Number(amount)) || Number(amount) < 0)) {
    return NextResponse.json(
      { error: "Invalid amount - must be a non-negative number" },
      { status: 400 }
    );
  }
  const finalAmount = Math.round(Number(amount) || Math.round(room.price * (channelCode === "BOOKING_COM" ? 1.18 : channelCode === "MAKEMYTRIP" ? 1.15 : 1.12) * nights));

  // AUDIT FIX (R3 — inventory integrity, two bugs):
  //  (a) A MISSING availability row was treated as SOLD OUT (inverted
  //      platform semantics: missing row = fully available) — every booking
  //      for a never-touched date 409'd.
  //  (b) The decrement was check-then-write with no transaction and no
  //      `available > 0` guard — two concurrent bookings for the last unit
  //      both passed and `available` went NEGATIVE (double-sold room).
  // Booking creation + blocking now run in ONE transaction with
  // createMany(skipDuplicates) + conditional decrement, exactly like
  // /api/bookings and /api/guest-booking.
  let booking;
  try {
    booking = await db.$transaction(
      async (tx) => {
        const stayDates = Array.from({ length: nights }, (_, i) => new Date(ci.getTime() + i * 24 * 60 * 60 * 1000));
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
            nights, guests: guestsNum,
            amount: finalAmount,
            source: channelCode,
            channelBookingId,
            status: "CONFIRMED",
            notes: `Imported from ${channel.name} via webhook`,
          },
        });
      },
      { timeout: 20000 },
    );
  } catch (err: any) {
    if (err?.message === "ROOM_SOLD_OUT" || err?.soldOutDate) {
      return NextResponse.json({
        error: "ROOM_SOLD_OUT",
        message: `Room ${room.name} is sold out for ${err.soldOutDate?.toDateString() || "the selected dates"}`,
        date: err.soldOutDate?.toISOString(),
      }, { status: 409 });
    }
    console.error("[channel-inbox] transaction failed:", err?.message || err);
    return NextResponse.json({ error: "Booking import failed" }, { status: 500 });
  }

  // Update channel stats
  await db.channelPartner.update({
    where: { code: channelCode },
    data: { lastSyncAt: new Date(), totalBookings: { increment: 1 } },
  });

  // Log the inbound booking
  await db.syncLog.create({
    data: {
      bookingId: booking.id,
      channel: channelCode,
      action: "BOOKING_RECEIVED",
      status: "SUCCESS",
      message: `Booking received from ${channel.name} (${channelBookingId}) · auto-created ${ref}`,
      payload: JSON.stringify({ channelBookingId, reference: ref, guestName }),
    },
  });

  // ===== BROADCAST BLOCK TO ALL OTHER CHANNELS =====
  // AUDIT FIX (R5 — fabricated sync results): this loop rolled a dice and
  // wrote fake SUCCESS/FAILED SyncLogs — 5% of REAL imports showed a
  // fabricated "Failed to sync to Booking.com" alarm in the admin sync
  // dashboard. It now uses the shared broadcastToChannels() helper, which
  // logs honestly (including [SIMULATED] markers when no real channel API
  // is configured).
  const syncResults = await broadcastToChannels({
    bookingId: booking.id,
    bookingRef: ref,
    roomSlug: room.slug,
    roomId: room.id,
    checkIn: ci,
    checkOut: co,
    sourceChannel: channelCode,
    action: "BLOCK",
  }).catch(() => [] as any[]);

  return NextResponse.json({
    booking: { ...booking, reference: ref },
    syncResults: {
      inboundFrom: channelCode,
      broadcastTo: syncResults.map((r: any) => r.channel),
      totalBroadcast: syncResults.length,
    },
    message: `Booking from ${channel.name} imported and inventory blocked.`,
  });
}
