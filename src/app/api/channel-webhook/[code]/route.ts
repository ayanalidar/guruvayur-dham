import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { broadcastToChannels } from "@/lib/channel-sync";
import { requireStaff, generateRef } from "@/lib/auth";

/**
 * Channel Partner Webhook - receives bookings from OTAs.
 *
 * Each channel partner POSTs their bookings to this endpoint:
 *   POST /api/channel-webhook/BOOKING_COM
 *   POST /api/channel-webhook/MAKEMYTRIP
 *   POST /api/channel-webhook/GOIBIBO
 *   POST /api/channel-webhook/AGODA
 *
 * Authentication: Bearer token in the Authorization header.
 * The token must match the `webhookUrl` field's query param
 * ?key=XXXX set in the ChannelPartner config, OR the `apiKey` field
 * on the ChannelPartner record (when added).
 *
 * For simplicity, we check the `X-Channel-Key` header against the
 * channel's `webhookUrl` ?key= param. Set this in /admin/settings.
 *
 * Body (from channel partner):
 *   {
 *     channelBookingId: string,
 *     roomSlug: string,
 *     guestName: string,
 *     guestPhone: string,
 *     guestEmail?: string,
 *     checkIn: string (ISO date),
 *     checkOut: string (ISO date),
 *     guests: number,
 *     amount: number (already calculated by channel)
 *   }
 *
 * Response:
 *   200 - booking imported, inventory blocked on all other channels
 *   409 - room sold out for those dates (double-booking prevented)
 *   401 - invalid API key
 *   404 - channel not found
 */

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ code: string }> }
) {
  const { code } = await params;
  const channelCode = code.toUpperCase();

  // Find the channel
  const channel = await db.channelPartner.findUnique({
    where: { code: channelCode },
  });

  if (!channel) {
    return NextResponse.json(
      { error: `Channel ${channelCode} not found` },
      { status: 404 }
    );
  }

  if (!channel.connected) {
    return NextResponse.json(
      { error: `Channel ${channelCode} is not connected` },
      { status: 403 }
    );
  }

  // Authenticate: check X-Channel-Key header against the webhookUrl ?key= param.
  // SECURITY (Phase B C9 fix): FAIL-CLOSED. Previously, if a channel's
  // webhookUrl had no ?key= param (the default for seeded channels), the
  // entire auth check was skipped - anyone could POST fake bookings that
  // would block inventory across all channels.
  const authHeader = req.headers.get("x-channel-key") || req.headers.get("authorization")?.replace("Bearer ", "");
  let expectedKey: string | null = null;
  try {
    expectedKey = new URL(channel.webhookUrl).searchParams.get("key");
  } catch {
    // webhookUrl is not a valid URL - no key to compare against.
    expectedKey = null;
  }

  if (!expectedKey || !authHeader || authHeader !== expectedKey) {
    return NextResponse.json(
      { error: "Invalid or missing API key. Configure the channel's webhookUrl with a ?key= param in /admin/channels." },
      { status: 401 }
    );
  }

  // Parse the booking payload
  // AUDIT FIX (R5): malformed JSON crashed with 500 before validation.
  let body: any = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const {
    channelBookingId,
    roomSlug,
    guestName,
    guestPhone,
    guestEmail,
    checkIn,
    checkOut,
    guests = 2,
    amount,
  } = body || {};

  // Validate required fields
  if (!channelBookingId || !roomSlug || !guestName || !guestPhone || !checkIn || !checkOut) {
    return NextResponse.json(
      { error: "Missing required fields: channelBookingId, roomSlug, guestName, guestPhone, checkIn, checkOut" },
      { status: 400 }
    );
  }

  // Check for duplicate (idempotency)
  // AUDIT FIX: the lookup wasn't scoped by channel — a channelBookingId that
  // exists in ANY channel (OTA IDs collide more than you'd think) was
  // reported as "already imported" with the OTHER channel's reference.
  const existing = await db.booking.findFirst({
    where: { channelBookingId, source: channelCode },
  });
  if (existing) {
    return NextResponse.json({
      message: "Booking already imported",
      booking: { reference: existing.reference },
    });
  }

  // Find the room
  const room = await db.room.findUnique({ where: { slug: roomSlug } });
  if (!room) {
    return NextResponse.json(
      { error: `Room ${roomSlug} not found` },
      { status: 404 }
    );
  }

  // Parse dates as UTC midnights (matches every other booking path; the old
  // local-midnight keys missed availability rows on non-UTC servers).
  const parseStayDate = (s: string): Date => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00.000Z`);
    const d = new Date(s);
    if (!isNaN(d.getTime())) d.setUTCHours(0, 0, 0, 0);
    return d;
  };
  const ci = parseStayDate(checkIn);
  const co = parseStayDate(checkOut);
  if (isNaN(ci.getTime()) || isNaN(co.getTime())) {
    return NextResponse.json({ error: "Invalid check-in/check-out date" }, { status: 400 });
  }
  const nights = Math.round((co.getTime() - ci.getTime()) / (1000 * 60 * 60 * 24));

  if (nights <= 0) {
    return NextResponse.json(
      { error: "Check-out must be after check-in" },
      { status: 400 }
    );
  }
  // AUDIT FIX (R5 — missing stay cap): channel-inbox caps stays at 30
  // nights but this endpoint didn't — a multi-year event ran ~1,800
  // sequential availability updates inside ONE 20s transaction (guaranteed
  // timeout / partial import). Same cap as everywhere else now.
  if (nights > 30) {
    return NextResponse.json(
      { error: "Stays longer than 30 nights must be entered manually (contact the front desk)." },
      { status: 400 }
    );
  }

  // Create the booking
  const ref = generateRef("GD");
  // AUDIT FIX (R5 — unvalidated amount): a negative or fractional `amount`
  // was persisted raw to the Int column, corrupting invoices and revenue
  // reports. Validate when supplied; the fallback (room.price × nights)
  // stays server-computed.
  if (amount !== undefined && amount !== null && (!Number.isFinite(Number(amount)) || Number(amount) < 0)) {
    return NextResponse.json(
      { error: "Invalid amount - must be a non-negative number" },
      { status: 400 }
    );
  }
  const finalAmount = Math.round(Number(amount) || Math.round(room.price * nights));

  // AUDIT FIX (overbooking race): this used to be check-then-act with an
  // UNCONDITIONAL decrement and no transaction — two concurrent OTA
  // bookings for the last room both passed the check, both created
  // CONFIRMED bookings, and `available` went to -1 (two guests, one room).
  // It also 409'd on MISSING availability rows (never-touched dates are
  // actually fully available). Now identical to /api/bookings: seed rows,
  // then conditionally decrement inside ONE transaction — sold out rolls
  // the whole thing back.
  let booking;
  try {
    booking = await db.$transaction(
      async (tx) => {
        const stayDates = Array.from(
          { length: nights },
          (_, i) => new Date(ci.getTime() + i * 24 * 60 * 60 * 1000),
        );
        await tx.availability.createMany({
          data: stayDates.map((d) => ({
            roomId: room.id,
            date: d,
            available: room.totalUnits,
          })),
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
            guestName,
            guestPhone,
            guestEmail: guestEmail || null,
            checkIn: ci,
            checkOut: co,
            nights,
            guests,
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
    if (err?.soldOutDate) {
      // Room sold out - return 409 so the channel shows "sold out"
      return NextResponse.json({
        error: "ROOM_SOLD_OUT",
        message: `Room ${room.name} is sold out for ${err.soldOutDate.toDateString()}`,
        date: err.soldOutDate.toISOString(),
      }, { status: 409 });
    }
    console.error("[channel-webhook] booking transaction failed:", err?.message || err);
    return NextResponse.json({ error: "Failed to import booking" }, { status: 500 });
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

  // Log the webhook delivery for the admin Webhook Deliveries dashboard.
  await db.webhookDelivery.create({
    data: {
      source: channelCode,
      eventType: "BOOKING_NEW",
      payload: JSON.stringify({ reference: ref, channelBookingId }).slice(0, 5000),
      status: "PROCESSED",
      message: `Booking ${ref} imported from ${channelCode}`,
      ipAddress: req.headers.get("x-forwarded-for") || "unknown",
    },
  }).catch(() => {});

  // Broadcast BLOCK to all OTHER channels
  const syncResults = await broadcastToChannels({
    bookingId: booking.id,
    bookingRef: ref,
    roomSlug: room.slug,
    roomId: room.id,
    checkIn: ci,
    checkOut: co,
    sourceChannel: channelCode,
    action: "BLOCK",
  });

  return NextResponse.json({
    booking: { reference: ref, amount: finalAmount, nights },
    syncResults: {
      inboundFrom: channelCode,
      broadcastTo: syncResults.map((s) => s.channel),
      successCount: syncResults.filter((s) => s.success).length,
      failedCount: syncResults.filter((s) => !s.success).length,
      details: syncResults,
    },
    message: `Booking from ${channel.name} imported. Inventory blocked on ${syncResults.filter((s) => s.success).length}/${syncResults.length} other channels.`,
  });
}

/**
 * GET /api/channel-webhook/[code] - health check for a channel.
 * Returns the channel's connection status + last sync time.
 * Useful for verifying the webhook URL is correct before configuring
 * it in Booking.com / MakeMyTrip partner dashboards.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ code: string }> }
) {
  // SECURITY: restrict to MANAGER + ACCOUNTANT - the response leaks webhook URL
  // (with ?key= secret stripped below) and channel partner setup details.
  const { error } = await requireStaff(req, ["MANAGER", "ACCOUNTANT"]);
  if (error) return error;

  const { code } = await params;
  const channelCode = code.toUpperCase();
  const channel = await db.channelPartner.findUnique({
    where: { code: channelCode },
  });

  if (!channel) {
    return NextResponse.json(
      { error: `Channel ${channelCode} not found` },
      { status: 404 }
    );
  }

  // SECURITY: strip ?key=SECRET from webhookUrl before returning - the key
  // is the channel's webhook auth secret and must not be exposed in any
  // API response. (The setup instructions tell admins where to find it.)
  let safeWebhookUrl = channel.webhookUrl;
  try {
    const u = new URL(channel.webhookUrl);
    u.searchParams.delete("key");
    safeWebhookUrl = u.toString();
  } catch {}

  return NextResponse.json({
    code: channel.code,
    name: channel.name,
    connected: channel.connected,
    lastSyncAt: channel.lastSyncAt,
    totalBookings: channel.totalBookings,
    webhookUrl: safeWebhookUrl,
    setup: {
      instructions: `Configure this webhook URL in your ${channel.name} partner dashboard:`,
      url: `https://guruvayurdham.co.in/api/channel-webhook/${channelCode}`,
      method: "POST",
      headers: channel.webhookUrl.includes("key=")
        ? { "X-Channel-Key": "<the key from your admin settings>" }
        : { note: "No API key set. Go to /#/admin/settings → Channel Partners to set one." },
    },
  });
}
