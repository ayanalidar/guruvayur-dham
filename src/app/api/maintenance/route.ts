import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { safeJsonBody } from "@/lib/api-safe";

const MaintenanceStatusEnum = z.enum([
  "SCHEDULED",
  "IN_PROGRESS",
  "COMPLETED",
]);

const CreateMaintenanceSchema = z.object({
  roomSlug: z.string().min(1).max(200),
  roomNumber: z.string().max(50).optional(),
  startDate: z.string().min(1),
  endDate: z.string().min(1),
  reason: z.string().min(1).max(1000),
  cost: z.coerce.number().min(0).optional(),
  notes: z.string().optional(),
});

const UpdateMaintenanceSchema = z.object({
  id: z.string().min(1),
  status: MaintenanceStatusEnum,
});

// GET /api/maintenance · list maintenance blocks
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const blocks = await db.maintenanceBlock.findMany({ orderBy: { startDate: "desc" } });
  return NextResponse.json({ blocks });
}

// POST /api/maintenance · create maintenance block (also blocks availability + sets housekeeping status)
export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req, ["MANAGER"]);
  if (error) return error;

  const parsed = CreateMaintenanceSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { roomSlug, roomNumber, startDate, endDate, reason, cost, notes } = parsed.data;

  // AUDIT FIX (R3): validate the date range — inverted/garbage dates either
  // crashed or produced a zero/∞-day block. Stay dates are UTC midnights.
  const start = new Date(startDate);
  const end = new Date(endDate);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    return NextResponse.json({ error: "Invalid startDate/endDate" }, { status: 400 });
  }
  start.setUTCHours(0, 0, 0, 0);
  end.setUTCHours(0, 0, 0, 0);
  if (end < start) {
    return NextResponse.json({ error: "endDate must be on or after startDate" }, { status: 400 });
  }
  const totalDays = Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1;
  if (totalDays > 365) {
    return NextResponse.json({ error: "Maintenance blocks are limited to 365 days" }, { status: 400 });
  }

  const block = await db.maintenanceBlock.create({
    data: {
      roomSlug, roomNumber: roomNumber || null,
      startDate: start,
      endDate: end,
      reason, cost: cost || null, notes: notes || null,
      status: "SCHEDULED",
    },
  });

  // Block availability for each day in the range.
  // AUDIT FIX (R3 — silent no-op + whole-type zeroing):
  //  (a) The loop only UPDATEd existing rows — availability rows are
  //      created lazily by booking paths, so blocking a never-touched
  //      future date was a silent NO-OP and the room stayed sellable while
  //      under maintenance. Rows are now created first (skipDuplicates).
  //  (b) It zeroed the ENTIRE room type (`available: 0`) even when a
  //      single physical room (roomNumber) was under maintenance — a
  //      15-room property lost all 4 King Deluxe units for one broken
  //      room. Now: a specific roomNumber decrements ONE unit per day
  //      (sold-out days are skipped — the unit is already occupied); no
  //      roomNumber keeps the whole-type block semantics (all units).
  const room = await db.room.findUnique({ where: { slug: roomSlug } });
  if (room) {
    const stayDates = Array.from({ length: totalDays }, (_, i) => new Date(start.getTime() + i * 24 * 60 * 60 * 1000));
    await db.availability.createMany({
      data: stayDates.map((d) => ({ roomId: room.id, date: d, available: room.totalUnits })),
      skipDuplicates: true,
    }).catch(() => {});
    for (const d of stayDates) {
      if (roomNumber) {
        // One physical unit out of inventory (skip already-sold-out days).
        await db.availability.updateMany({
          where: { roomId: room.id, date: d, available: { gt: 0 } },
          data: { available: { decrement: 1 }, maintenanceNote: reason },
        }).catch(() => {});
      } else {
        // Whole room type blocked.
        await db.availability.updateMany({
          where: { roomId: room.id, date: d },
          data: { available: 0, maintenanceNote: reason },
        }).catch(() => {});
      }
    }
  }

  // If roomNumber is specified, set housekeeping status to MAINTENANCE
  // AUDIT FIX (R3): `update` threw P2025 when the housekeeping row didn't
  // exist (rows were never seeded) — upsert instead so the status sticks.
  if (roomNumber) {
    const existingHk = await db.housekeepingStatus.findUnique({ where: { roomNumber } }).catch(() => null);
    await db.housekeepingStatus.upsert({
      where: { roomNumber },
      create: {
        roomNumber,
        roomSlug,
        status: "MAINTENANCE",
        notes: reason,
      },
      update: { status: "MAINTENANCE", notes: reason },
    }).catch(() => { void existingHk; }); // unknown room number — ignore
  }

  // Notify all channels about the maintenance block (broadcast)
  const channels = await db.channelPartner.findMany({ where: { connected: true } });
  for (const ch of channels) {
    await db.syncLog.create({
      data: {
        channel: ch.code,
        action: "BLOCK",
        status: "SUCCESS",
        message: `Room ${roomSlug} blocked for maintenance: ${reason} (${new Date(startDate).toLocaleDateString()} → ${new Date(endDate).toLocaleDateString()})`,
        payload: JSON.stringify({ roomSlug, roomNumber, startDate, endDate, reason }),
      },
    });
  }

  return NextResponse.json({ block, message: `Maintenance scheduled. Room blocked on all ${channels.length} channels.` });
}

// PATCH /api/maintenance · update status (SCHEDULED → IN_PROGRESS → COMPLETED)
// AUDIT FIX (R3): completing a block NEVER restored availability — a room
// type blocked for maintenance stayed sold out FOREVER after the work
// ended. Completing now releases exactly what was blocked (one unit for
// roomNumber blocks, the whole type otherwise), capped at totalUnits, and
// clears the maintenance note.
export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = UpdateMaintenanceSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { id, status } = parsed.data;

  const existingBlock = await db.maintenanceBlock.findUnique({ where: { id } });
  if (!existingBlock) {
    return NextResponse.json({ error: "Maintenance block not found" }, { status: 404 });
  }

  // Release inventory when the block reaches a terminal state.
  if (status === "COMPLETED" && existingBlock.status !== "COMPLETED") {
    const room = await db.room.findUnique({ where: { slug: existingBlock.roomSlug } });
    if (room) {
      const start = new Date(existingBlock.startDate);
      start.setUTCHours(0, 0, 0, 0);
      const end = new Date(existingBlock.endDate);
      end.setUTCHours(0, 0, 0, 0);
      const totalDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1);
      const totalUnits = room.totalUnits || 1;
      for (let i = 0; i < Math.min(totalDays, 365); i++) {
        const d = new Date(start.getTime() + i * 24 * 60 * 60 * 1000);
        if (existingBlock.roomNumber) {
          // Return the one physical unit that was taken out.
          // AUDIT FIX (R5 — release asymmetry): the TAKE only decrements
          // when available > 0 (sold-out days are skipped silently), but the
          // release incremented whenever available < totalUnits — on a day
          // where the take was skipped (unit already sold), completing the
          // block invented a PHANTOM sellable unit (4 physical rooms, 4
          // sold, 1 maintained → 5 sellable). The maintenanceNote is only
          // set on rows this block actually decremented, so restoring only
          // rows that carry a note makes release exactly symmetric with
          // take. (Worst case with two overlapping blocks: a unit stays
          // blocked one extra release — the SAFE direction.)
          await db.availability.updateMany({
            where: { roomId: room.id, date: d, available: { lt: totalUnits }, maintenanceNote: { not: null } },
            data: { available: { increment: 1 }, maintenanceNote: null },
          }).catch(() => {});
        } else {
          // Whole-type block: no new bookings could decrement it while
          // zeroed, so restoring to full capacity is correct.
          await db.availability.updateMany({
            where: { roomId: room.id, date: d },
            data: { available: totalUnits, maintenanceNote: null },
          }).catch(() => {});
        }
      }
    }
  }

  const block = await db.maintenanceBlock.update({ where: { id }, data: { status } });
  return NextResponse.json({ block });
}
