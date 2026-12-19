import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { getSetting } from "@/lib/settings";
import { processCancellation } from "@/lib/cancellation";
import { safeJsonBody } from "@/lib/api-safe";

// Default room config (used if CMS doesn't have one)
// AUDIT FIX (R3 inventory mismatch): this grid had 5× super-deluxe and
// 2× family-comfort while the canonical unit counts (refresh-rooms + seed)
// say 4× super-deluxe and 3× family-comfort. The grid could auto-assign a
// 5th King Deluxe that inventory says doesn't exist, while a legitimate
// 3rd Family Comfort booking rendered UNASSIGNED. Room 204 is re-typed so
// the grid matches the sellable inventory (4/4/3/2/2 = 15).
const DEFAULT_ROOMS = [
  { number: "101", floor: 1, type: "deluxe-room", typeName: "Family Suit / Quad" },
  { number: "102", floor: 1, type: "super-deluxe-room", typeName: "King Deluxe" },
  { number: "103", floor: 1, type: "super-deluxe-room", typeName: "King Deluxe" },
  { number: "104", floor: 1, type: "superior-room", typeName: "Premium Double Bed" },
  { number: "105", floor: 1, type: "superior-room", typeName: "Premium Double Bed" },
  { number: "106", floor: 1, type: "family-comfort-triple-room", typeName: "Family Comfort Triple" },
  { number: "107", floor: 1, type: "family-comfort-triple-room", typeName: "Family Comfort Triple" },
  { number: "201", floor: 2, type: "deluxe-room", typeName: "Family Suit / Quad" },
  { number: "202", floor: 2, type: "super-deluxe-room", typeName: "King Deluxe" },
  { number: "203", floor: 2, type: "super-deluxe-room", typeName: "King Deluxe" },
  { number: "204", floor: 2, type: "family-comfort-triple-room", typeName: "Family Comfort Triple" },
  { number: "205", floor: 2, type: "superior-room", typeName: "Premium Double Bed" },
  { number: "206", floor: 2, type: "superior-room", typeName: "Premium Double Bed" },
  { number: "207", floor: 2, type: "gvd-suite", typeName: "Privilege Suite" },
  { number: "208", floor: 2, type: "gvd-suite", typeName: "Privilege Suite" },
];

/**
 * GET /api/admin/reservations?startDate=YYYY-MM-DD&days=7
 * Returns calendar data: rooms, dates, bookings (auto-assigned), stats.
 */
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const startDateStr = req.nextUrl.searchParams.get("startDate") || new Date().toISOString().slice(0, 10);
  // AUDIT FIX (R5): ?days=abc produced NaN (Math.min(NaN,31)) and
  // ?startDate=abc produced Invalid Dates — both crashed the Prisma query
  // with a 500. Validate both and 400 on garbage.
  const parsedDays = parseInt(req.nextUrl.searchParams.get("days") || "7");
  const days = Math.min(Number.isNaN(parsedDays) ? 7 : Math.max(1, parsedDays), 31);
  const startDate = new Date(startDateStr);
  if (isNaN(startDate.getTime())) {
    return NextResponse.json({ error: "Invalid startDate - use YYYY-MM-DD" }, { status: 400 });
  }

  // Read room config from CMS (editable); fallback to defaults
  let ROOMS = DEFAULT_ROOMS;
  try {
    const cmsRooms = await getSetting("reservation.rooms");
    if (cmsRooms) {
      const parsed = JSON.parse(cmsRooms);
      if (Array.isArray(parsed) && parsed.length > 0) ROOMS = parsed;
    }
  } catch { /* use defaults */ }

  // AUDIT FIX (R3 TZ safety): stay dates are stored as UTC midnights — the
  // old setHours(0,0,0,0) (server-LOCAL midnight) shifted every grid bound
  // by −5:30h when the server runs TZ=Asia/Kolkata, making column labels
  // and overlap windows off by one day. All bounds are UTC midnights now.
  startDate.setUTCHours(0, 0, 0, 0);
  const endDate = new Date(startDate); endDate.setUTCDate(endDate.getUTCDate() + days);

  try {
    // AUDIT FIX (take:100 + historical rows): the overlap query was capped
    // at 100 rows ordered by checkIn — once the property passed 100
    // bookings, NEWEST overlapping bookings silently vanished from the
    // grid and their nights rendered as Vacant.
    const bookings = await db.booking.findMany({ take: 500,
      where: { AND: [{ checkIn: { lt: endDate } }, { checkOut: { gt: startDate } }, { status: { not: "CANCELLED" } }] },
      include: { room: true },
      orderBy: { checkIn: "asc" },
    });

    // AUDIT FIX (room-assignment collision): the conflict check read
    // other.roomNumber from the RAW DB rows — always null for unassigned
    // bookings — so two overlapping same-type bookings both got "the lowest
    // free room number" and the second became invisible in the grid.
    // Assignments made within this pass are now tracked in-memory.
    const assignedInPass = new Map<string, { id: string; checkIn: Date; checkOut: Date }>();
    const assignedBookings = bookings.map(b => {
      let roomNumber = b.roomNumber;
      if (!roomNumber) {
        const roomsOfType = ROOMS.filter((r: any) => r.type === b.room?.slug);
        for (const r of roomsOfType) {
          const holder = assignedInPass.get(r.number);
          const conflict = bookings.some(other =>
            other.id !== b.id &&
            (other.roomNumber === r.number || (holder && holder.id === other.id)) &&
            other.checkIn < b.checkOut && other.checkOut > b.checkIn
          );
          if (!conflict) {
            roomNumber = r.number;
            assignedInPass.set(r.number, { id: b.id, checkIn: b.checkIn, checkOut: b.checkOut });
            break;
          }
        }
      } else if (!assignedInPass.has(roomNumber)) {
        assignedInPass.set(roomNumber, { id: b.id, checkIn: b.checkIn, checkOut: b.checkOut });
      }
      return {
        id: b.id, reference: b.reference, guestName: b.guestName, guestPhone: b.guestPhone,
        checkIn: b.checkIn.toISOString(), checkOut: b.checkOut.toISOString(), nights: b.nights,
        amount: b.amount, status: b.status, source: b.source,
        roomNumber: roomNumber || "UNASSIGNED", roomType: b.room?.name || "Unknown", roomSlug: b.room?.slug || "",
      };
    });

    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    const tomorrow = new Date(today); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const [arrivals, departures, inHouse] = await Promise.all([
      db.booking.count({ where: { checkIn: { gte: today, lt: tomorrow }, status: { in: ["CONFIRMED", "CHECKED_IN"] } } }),
      db.booking.count({ where: { checkOut: { gte: today, lt: tomorrow }, status: { in: ["CHECKED_IN", "CHECKED_OUT"] } } }),
      db.booking.count({ where: { checkIn: { lt: tomorrow }, checkOut: { gt: today }, status: { in: ["CONFIRMED", "CHECKED_IN"] } } }),
    ]);

    const dates: Array<{ date: string; dayName: string; dayNum: number; isToday: boolean }> = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(startDate.getTime() + i * 24 * 60 * 60 * 1000);
      const td = new Date(); td.setUTCHours(0, 0, 0, 0);
      dates.push({ date: d.toISOString().slice(0, 10), dayName: d.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }), dayNum: d.getUTCDate(), isToday: d.getTime() === td.getTime() });
    }

    return NextResponse.json({ rooms: ROOMS, dates, bookings: assignedBookings, stats: { arrivals, departures, inHouse, available: ROOMS.length - inHouse, totalRooms: ROOMS.length } });
  } catch (e: any) {
    return NextResponse.json({ error: "Failed to load reservations", message: e?.message }, { status: 500 });
  }
}

/**
 * PATCH /api/admin/reservations
 *
 * Update a booking's room number, guest name, and/or status.
 * Body: { bookingId, roomNumber?, guestName?, status? }
 *
 * AUDIT FIX (CRITICAL): this route used to be a RAW `db.booking.update`
 * — the reservation grid's Cancel button released NO availability, issued
 * NO refund, told NO channels; CANCELLED → CONFIRMED re-blocked nothing
 * (instant overbooking); and ANY status string was accepted from any
 * state. It now implements the SAME transition semantics as
 * PATCH /api/bookings:
 *   - → CANCELLED: full processCancellation (policy refund on amount
 *     actually paid + availability release + channel UNBLOCK + notify)
 *   - CANCELLED → active: re-blocks every night (409 if sold out since)
 *   - CHECKED_OUT → PENDING/ON_HOLD and CANCELLED → CHECKED_IN/OUT are
 *     rejected as nonsensical.
 *
 * Auth: any staff role.
 */
const UpdateSchema = z.object({
  bookingId: z.string().min(1),
  roomNumber: z.string().max(10).optional(),
  guestName: z.string().max(200).optional(),
  // Allow status transitions - validated against the known status list
  // to prevent arbitrary strings from being persisted to the Booking table.
  status: z.enum([
    "ON_HOLD",
    "CONFIRMED",
    "CHECKED_IN",
    "CHECKED_OUT",
    "CANCELLED",
    "PENDING", // legacy status from COD bookings
  ]).optional(),
});

export async function PATCH(req: NextRequest) {
  const { session, error } = await requireStaff(req);
  if (error) return error;

  const parsed = UpdateSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  }

  const { bookingId, roomNumber, guestName, status } = parsed.data;

  try {
    // Fetch current state (room context needed for cancellation/re-block).
    const existing = await db.booking.findUnique({
      where: { id: bookingId },
      include: { room: { select: { slug: true, name: true, totalUnits: true } } },
    });
    if (!existing) {
      return NextResponse.json({ error: "Booking not found" }, { status: 404 });
    }
    const oldStatus = existing.status;

    // ── Nonsensical transitions ────────────────────────────────────────
    if (oldStatus === "CANCELLED" && (status === "CHECKED_IN" || status === "CHECKED_OUT")) {
      return NextResponse.json(
        { error: "A cancelled booking cannot be checked in/out. Restore it to CONFIRMED first." },
        { status: 400 },
      );
    }
    if (oldStatus === "CHECKED_OUT" && (status === "PENDING" || status === "ON_HOLD")) {
      return NextResponse.json(
        { error: "A checked-out booking cannot go back to PENDING/ON_HOLD." },
        { status: 400 },
      );
    }

    // ── CANCELLED → active: re-block availability first ────────────────
    if (oldStatus === "CANCELLED" && status && status !== "CANCELLED") {
      try {
        // AUDIT FIX (R5 — double-restore race): like the bookings-panel
        // PATCH, two concurrent restores both re-blocked every night and
        // one booking permanently ate 2 units. The whole restore (atomic
        // CANCELLED→RESTORING claim + inventory re-block + booking update)
        // is now ONE transaction.
        const updated = await db.$transaction(
          async (tx) => {
            const claim = await tx.booking.updateMany({
              where: { id: bookingId, status: "CANCELLED" },
              data: { status: "RESTORING" },
            });
            if (claim.count === 0) {
              throw new Error("ALREADY_RESTORED");
            }
            const ci = new Date(existing.checkIn);
            ci.setUTCHours(0, 0, 0, 0);
            const stayDates = Array.from(
              { length: existing.nights || 0 },
              (_, i) => new Date(ci.getTime() + i * 24 * 60 * 60 * 1000),
            );
            await tx.availability.createMany({
              data: stayDates.map((d) => ({
                roomId: existing.roomId,
                date: d,
                available: existing.room.totalUnits,
              })),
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
            const data: any = {};
            if (roomNumber !== undefined) data.roomNumber = roomNumber || null;
            if (guestName !== undefined) data.guestName = guestName;
            data.status = status;
            return await tx.booking.update({
              where: { id: bookingId },
              data,
              select: {
                id: true, reference: true, guestName: true, roomNumber: true,
                checkIn: true, checkOut: true, status: true, source: true,
              },
            });
          },
          { timeout: 20000 },
        );
        return NextResponse.json({ ok: true, booking: updated });
      } catch (err: any) {
        if (err?.message === "ALREADY_RESTORED") {
          return NextResponse.json(
            { error: "This booking was just restored by another request. Refresh to see the current state." },
            { status: 409 },
          );
        }
        if (err?.soldOutDate) {
          return NextResponse.json(
            {
              error: `Cannot restore booking: ${existing.room.name} is sold out on ${err.soldOutDate.toDateString()}.`,
            },
            { status: 409 },
          );
        }
        console.error("[reservations PATCH] re-block failed:", err?.message || err);
        return NextResponse.json({ error: "Failed to restore booking - no changes made" }, { status: 500 });
      }
    }

    // ── → CANCELLED: full cancellation flow (refund + release + notify) ─
    let cancellation: any = null;
    if (status === "CANCELLED" && oldStatus !== "CANCELLED") {
      try {
        cancellation = await processCancellation({
          booking: existing,
          reason: `Status changed to CANCELLED by ${session?.user?.name || "staff"} via reservation grid`,
          refundMode: "POLICY",
          actorName: session?.user?.name,
        });
      } catch (e: any) {
        if (e?.message === "ALREADY_CANCELLED") {
          return NextResponse.json(
            { error: "This booking was just cancelled by another request. Refresh to see the current state." },
            { status: 409 },
          );
        }
        throw e;
      }
      // processCancellation already wrote status + audit note; apply the
      // other requested fields (room/guest) on top.
      const data: any = {};
      if (roomNumber !== undefined) data.roomNumber = roomNumber || null;
      if (guestName !== undefined) data.guestName = guestName;
      if (Object.keys(data).length > 0) {
        await db.booking.update({ where: { id: bookingId }, data });
      }
      const updated = await db.booking.findUnique({
        where: { id: bookingId },
        select: { id: true, reference: true, guestName: true, roomNumber: true, checkIn: true, checkOut: true, status: true, source: true },
      });
      return NextResponse.json({ ok: true, booking: updated, cancellation });
    }

    // ── Regular update (room number / guest name / forward transitions) ─
    const data: any = {};
    if (roomNumber !== undefined) data.roomNumber = roomNumber || null;
    if (guestName !== undefined) data.guestName = guestName;
    if (status !== undefined) data.status = status;

    const updated = await db.booking.update({
      where: { id: bookingId },
      data,
      select: {
        id: true, reference: true, guestName: true, roomNumber: true,
        checkIn: true, checkOut: true, status: true, source: true,
      },
    });

    return NextResponse.json({ ok: true, booking: updated });
  } catch (e: any) {
    console.error("[reservations PATCH] Error:", e?.message);
    return NextResponse.json({ error: "Failed to update booking", message: e?.message }, { status: 500 });
  }
}

/**
 * PUT /api/admin/reservations
 *
 * Update room configuration (the 15 room numbers + type mappings).
 * Body: { rooms: [{ number, floor, type, typeName }] }
 *
 * Stored as a CMS content block: reservation.rooms (JSON string).
 */
const RoomConfigSchema = z.object({
  rooms: z.array(z.object({
    number: z.string().max(10),
    floor: z.number().int(),
    type: z.string().max(200),
    typeName: z.string().max(200),
  })).min(1).max(100),
});

export async function PUT(req: NextRequest) {
  const { error } = await requireStaff(req, ["MANAGER"]);
  if (error) return error;

  const parsed = RoomConfigSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid room config", details: parsed.error.flatten() }, { status: 400 });
  }

  try {
    const json = JSON.stringify(parsed.data.rooms);
    await db.contentBlock.upsert({
      where: { key: "reservation.rooms" },
      create: { key: "reservation.rooms", value: json, category: "reservation", label: "Room Configuration (15 rooms)" },
      update: { value: json },
    });

    return NextResponse.json({ ok: true, rooms: parsed.data.rooms });
  } catch (e: any) {
    return NextResponse.json({ error: "Failed to save room config", message: e?.message }, { status: 500 });
  }
}
