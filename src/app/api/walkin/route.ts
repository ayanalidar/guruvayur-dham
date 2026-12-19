import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { generateRef, requireStaff } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";
import { calculateRoomPrice } from "@/lib/pricing";
import { broadcastToChannels } from "@/lib/channel-sync";

const CreateWalkinSchema = z.object({
  roomSlug: z.string().min(1).max(200),
  guestName: z.string().min(1).max(200),
  guestPhone: z.string().min(1).max(30),
  // AUDIT FIX (R5): the admin WalkInDialog has no email input and always
  // sends guestEmail:"" — z.string().email() rejects the empty string, so
  // EVERY walk-in creation from the UI 400'd. Treat "" as "no email".
  guestEmail: z
    .union([z.literal(""), z.string().email()])
    .optional()
    .transform((v) => (v ? v : undefined)),
  checkIn: z.string().min(1),
  checkOut: z.string().min(1),
  guests: z.coerce.number().int().min(1).max(20).optional(),
  notes: z.string().optional(),
});

const MAX_NIGHTS = 30;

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

// POST /api/walkin · create a walk-in booking (front desk use)
// Same as POST /api/bookings but with source=WALKIN hardcoded.
//
// SECURITY (was UNAUTHENTICATED - anyone could create confirmed bookings
// and drain inventory): now requires a staff session.
// Also uses the dynamic pricing engine (was flat room.price × nights,
// ignoring weekend/festival rates) and an ATOMIC availability block
// (was check-then-decrement, could go negative).
export async function POST(req: NextRequest) {
  const { session, error } = await requireStaff(req);
  if (error) return error;

  // Rate limit walk-in creation (defensive even for staff).
  const rl = await rateLimit(req, { window: 60, max: 10, key: "walkin" });
  if (!rl.ok) return NextResponse.json({ error: "Too many walk-in requests. Please wait a minute." }, { status: 429 });

  let body: any = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = CreateWalkinSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { roomSlug, guestName, guestPhone, guestEmail, checkIn, checkOut, guests, notes } = parsed.data;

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

  // Dynamic pricing (weekend/festival/last-minute rules) - matches what
  // the website would charge for the same dates.
  const pricing = await calculateRoomPrice(roomSlug, ci, co);
  const amount = pricing.totalPrice;

  // ===== ATOMIC: booking create + availability block =====
  // Missing availability rows are created as fully-available first
  // (previously a missing row was treated as SOLD OUT, blocking all
  // future dates that had never been booked). Conditional decrement
  // guarantees availability never goes negative.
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
            source: "WALKIN",
            notes: notes
              ? `${notes}\n[walk-in · by ${session?.user?.name || "staff"} · dynamic price ₹${amount}]`
              : `Walk-in booking at front desk (by ${session?.user?.name || "staff"}, dynamic price ₹${amount})`,
            status: "CONFIRMED",
          },
        });
      },
      { timeout: 20000 },
    );
  } catch (err: any) {
    if (err?.soldOutDate) {
      return NextResponse.json({
        error: `Room not available on ${err.soldOutDate.toDateString()}`,
        date: err.soldOutDate.toISOString(),
      }, { status: 409 });
    }
    console.error("[POST /api/walkin] transaction failed:", err?.message || err);
    return NextResponse.json({ error: "Walk-in booking failed - please try again" }, { status: 500 });
  }

  // ===== Broadcast BLOCK to channel partners (shared helper) =====
  const syncResults = await broadcastToChannels({
    bookingId: booking.id,
    bookingRef: ref,
    roomSlug,
    roomId: room.id,
    checkIn: ci,
    checkOut: co,
    sourceChannel: "WALKIN",
    action: "BLOCK",
  }).catch(() => []);

  // Realtime event so dashboards update live
  try {
    await fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "booking:new",
        data: { reference: ref, guestName, roomSlug, amount, source: "WALKIN", checkIn: ci, checkOut: co },
      }),
    });
  } catch {}

  return NextResponse.json({
    booking: { ...booking, reference: ref, amount, nights },
    syncResults: {
      totalChannels: syncResults.length,
      success: syncResults.filter((r) => r.success).length,
      failed: syncResults.filter((r) => !r.success).length,
      details: syncResults,
    },
    message: `Walk-in booking created. Room ${room.name} blocked on all ${syncResults.length} channel partners.`,
  });
}
