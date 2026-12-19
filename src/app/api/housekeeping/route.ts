import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { safeJsonBody } from "@/lib/api-safe";

const HousekeepingStatusEnum = z.enum([
  "READY",
  "OCCUPIED",
  "DIRTY",
  "CLEANING",
  "INSPECT",
  "MAINTENANCE",
]);

const UpdateHousekeepingSchema = z.object({
  roomNumber: z.string().min(1).max(50),
  status: HousekeepingStatusEnum,
  assignedTo: z.string().max(200).optional(),
  notes: z.string().optional(),
});

const BulkUpdateHousekeepingSchema = z.object({
  fromStatus: HousekeepingStatusEnum,
  toStatus: HousekeepingStatusEnum,
  assignedTo: z.string().max(200).optional(),
});

// AUDIT FIX (R3 dead feature): nothing in the codebase ever CREATED
// HousekeepingStatus rows, and PATCH used `update` — on a fresh DB every
// status change threw P2025 → 500 and the board was permanently empty.
// The physical room → room-type map mirrors the reservation grid config.
const PHYSICAL_ROOMS: Array<{ number: string; slug: string }> = [
  { number: "101", slug: "deluxe-room" },
  { number: "102", slug: "super-deluxe-room" },
  { number: "103", slug: "super-deluxe-room" },
  { number: "104", slug: "superior-room" },
  { number: "105", slug: "superior-room" },
  { number: "106", slug: "family-comfort-triple-room" },
  { number: "107", slug: "family-comfort-triple-room" },
  { number: "201", slug: "deluxe-room" },
  { number: "202", slug: "super-deluxe-room" },
  { number: "203", slug: "super-deluxe-room" },
  { number: "204", slug: "family-comfort-triple-room" },
  { number: "205", slug: "superior-room" },
  { number: "206", slug: "superior-room" },
  { number: "207", slug: "gvd-suite" },
  { number: "208", slug: "gvd-suite" },
];

/** Auto-seed the 15 physical rooms on first use (idempotent). */
async function ensureHousekeepingRows(): Promise<void> {
  const count = await db.housekeepingStatus.count();
  if (count > 0) return;
  await db.housekeepingStatus.createMany({
    data: PHYSICAL_ROOMS.map((r) => ({
      roomNumber: r.number,
      roomSlug: r.slug,
      status: "READY",
    })),
    skipDuplicates: true,
  }).catch(() => {});
}

// GET /api/housekeeping · list all rooms with status
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  // AUDIT FIX (R3): seed the physical rooms on first use so the board is
  // never empty on a fresh database.
  await ensureHousekeepingRows().catch(() => {});

  const status = req.nextUrl.searchParams.get("status");
  const where: any = {};
  if (status) where.status = status;
  const rooms = await db.housekeepingStatus.findMany({
    where,
    orderBy: { roomNumber: "asc" },
  });
  return NextResponse.json({ rooms });
}

// PATCH /api/housekeeping · update room status
// body: { roomNumber, status, assignedTo?, notes? }
export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = UpdateHousekeepingSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { roomNumber, status, assignedTo, notes } = parsed.data;
  const data: any = { status };
  if (assignedTo !== undefined) data.assignedTo = assignedTo;
  if (notes !== undefined) data.notes = notes;
  if (status === "READY") data.lastCleanedAt = new Date();

  // AUDIT FIX (R3): `update` threw P2025 (500) when the row didn't exist —
  // nothing ever created rows, so EVERY status change failed. Upsert: if
  // the room number is one of the 15 known physical rooms, create the row
  // on first touch; otherwise 404 with the known list.
  const known = PHYSICAL_ROOMS.find((r) => r.number === roomNumber);
  const existing = await db.housekeepingStatus.findUnique({ where: { roomNumber } });
  if (!existing && !known) {
    return NextResponse.json(
      { error: `Unknown room "${roomNumber}". Known rooms: ${PHYSICAL_ROOMS.map((r) => r.number).join(", ")}` },
      { status: 404 },
    );
  }
  const room = await db.housekeepingStatus.upsert({
    where: { roomNumber },
    create: {
      roomNumber,
      roomSlug: known?.slug || existing?.roomSlug || "unknown",
      status,
      ...(assignedTo !== undefined ? { assignedTo } : {}),
      ...(notes !== undefined ? { notes } : {}),
      ...(status === "READY" ? { lastCleanedAt: new Date() } : {}),
    },
    update: data,
  });
  return NextResponse.json({ room });
}

// POST /api/housekeeping · bulk update (e.g., mark all dirty rooms as cleaning)
export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = BulkUpdateHousekeepingSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { fromStatus, toStatus, assignedTo } = parsed.data;
  const result = await db.housekeepingStatus.updateMany({
    where: { status: fromStatus },
    data: { status: toStatus, assignedTo: assignedTo || null, lastCleanedAt: toStatus === "READY" ? new Date() : undefined },
  });
  return NextResponse.json({ updated: result.count });
}
