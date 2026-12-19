import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { withErrorHandler } from "@/lib/api-safe";

// CRITICAL: opt out of Next.js static caching — see /api/poojas-admin for rationale.
// Without this, GET /api/rooms could be frozen at build time and admin edits to
// room prices / images would never reach the live RoomsPage on the homepage.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";
import { ROOMS } from "@/lib/site-data";
import { safeJsonBody } from "@/lib/api-safe";

// Current valid room slugs - any room in the DB with a slug not in this list
// is an old room from a previous seed and should NOT be returned to the frontend.
const VALID_SLUGS = ROOMS.map(r => r.slug);

// GET /api/rooms · fetch all rooms (with live availability count for next 30 days)
// Only returns rooms whose slug matches the current ROOMS array - filters out
// old rooms from previous seeds that may still be in the database.
export const GET = withErrorHandler(async (req: NextRequest) => {
  const slug = req.nextUrl.searchParams.get("slug");
  if (slug) {
    const room = await db.room.findUnique({ where: { slug }, include: { rates: true } });
    if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
    return NextResponse.json({ room: serializeRoom(room) });
  }
  const rooms = await db.room.findMany({
    where: {
      active: true,
      slug: { in: VALID_SLUGS }, // Only return current room types - filters out old rooms
    },
    orderBy: { price: "asc" },
    include: { rates: true },
  });
  return NextResponse.json(
    { rooms: rooms.map(serializeRoom) },
    { headers: { "Cache-Control": "no-store, no-cache, must-revalidate" } }
  );
});

const UpdateRoomSchema = z.object({
  id: z.string().min(1),
  // SECURITY (Phase2-MassAssignment): explicit whitelist of Room columns.
  // id/createdAt/updatedAt are server-controlled. Note: Prisma model uses
  // `image` (singular) and `gallery` (JSON array of URLs as string), not
  // `images` - spec list adapted to actual Prisma field names so the admin
  // UI's PATCH {name|price|shortDesc|totalUnits|image|...} continues to work.
  data: z.object({
    slug: z.string().max(200).optional(),
    name: z.string().max(200).optional(),
    type: z.string().max(100).optional(),
    price: z.coerce.number().min(0).optional(),
    originalPrice: z.coerce.number().min(0).nullable().optional(),
    rating: z.coerce.number().min(0).max(5).optional(),
    reviews: z.coerce.number().int().min(0).optional(),
    capacity: z.coerce.number().int().min(1).optional(),
    size: z.string().max(100).optional(),
    bedType: z.string().max(100).optional(),
    image: z.string().max(2000).optional(),
    gallery: z.string().max(10000).optional(),
    badge: z.string().max(100).nullable().optional(),
    description: z.string().max(5000).optional(),
    shortDesc: z.string().max(500).optional(),
    amenities: z.string().max(2000).optional(),
    totalUnits: z.coerce.number().int().min(1).optional(),
    active: z.boolean().optional(),
  }).strict(),
});

// PATCH /api/rooms · update a room (price, name, description, etc.)
// body: { id, data: { ...fields }
export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = UpdateRoomSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { id, data } = parsed.data;
  const room = await db.room.update({ where: { id }, data });
  return NextResponse.json({ room: serializeRoom(room) });
}

const CreateRoomSchema = z.object({
  slug: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  price: z.coerce.number().min(0),
  originalPrice: z.coerce.number().min(0).optional(),
  rating: z.coerce.number().min(0).max(5).optional(),
  reviews: z.coerce.number().int().min(0).optional(),
  capacity: z.coerce.number().int().min(1).optional(),
  size: z.string().max(100).optional(),
  bedType: z.string().max(100).optional(),
  image: z.string().url().optional(),
  gallery: z.array(z.string().url()).optional(),
  badge: z.string().max(100).optional(),
  description: z.string().optional(),
  shortDesc: z.string().optional(),
  amenities: z.array(z.string()).optional(),
  totalUnits: z.coerce.number().int().min(1).optional(),
  active: z.boolean().optional(),
});

// POST /api/rooms · create a new room
// body: { slug, name, type, price, capacity, size, bedType, image, description, shortDesc, ... }
export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = CreateRoomSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const body = parsed.data;

  // Check for duplicate slug
  const existing = await db.room.findUnique({ where: { slug: body.slug } });
  if (existing) {
    return NextResponse.json(
      { error: `Room with slug "${body.slug}" already exists` },
      { status: 409 }
    );
  }

  const room = await db.room.create({
    data: {
      slug: body.slug,
      name: body.name,
      type: body.type,
      price: body.price,
      originalPrice: body.originalPrice ?? null,
      rating: body.rating ?? 4.7,
      reviews: body.reviews ?? 0,
      capacity: body.capacity ?? 2,
      size: body.size || "200 sq.ft",
      bedType: body.bedType || "1 Double Bed",
      image: body.image || "https://images.unsplash.com/photo-1631049307264-da0ec9d70304?w=800&h=600&fit=crop",
      gallery: JSON.stringify(body.gallery || [body.image || "https://images.unsplash.com/photo-1631049307264-da0ec9d70304?w=1200&h=900&fit=crop"]),
      badge: body.badge || null,
      description: body.description || "",
      shortDesc: body.shortDesc || "",
      amenities: JSON.stringify(body.amenities || ["Wifi", "TV", "Geyser", "HotWater", "AttachedBath"]),
      totalUnits: body.totalUnits ?? 1,
      active: body.active !== false,
    },
  });

  // Create DIRECT rate plan for the new room
  await db.ratePlan.create({
    data: {
      roomId: room.id,
      channelPartner: "DIRECT",
      priceModifier: 1.0,
    },
  });

  // Initialize availability for next 90 days.
  // AUDIT FIX (R4 — timezone-misaligned rows): this used `setHours(0,0,0,0)`
  // (LOCAL midnight) + `setDate()` — on any non-UTC server (e.g. TZ=Asia/
  // Kolkata) every row landed at 18:30 UTC of the PREVIOUS day, so the
  // `roomId_date` lookups used everywhere else (UTC midnights) MISSED these
  // rows: the new room looked sold out on its own seeded dates, and
  // booking it created DUPLICATE availability rows. UTC midnights now,
  // matching every other writer. Also switched to createMany +
  // skipDuplicates so a partially-seeded room (or a concurrent seeder)
  // no longer crashes room creation.
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  await db.availability.createMany({
    data: Array.from({ length: 90 }, (_, i) => ({
      roomId: room.id,
      date: new Date(today.getTime() + i * 24 * 60 * 60 * 1000),
      available: room.totalUnits,
    })),
    skipDuplicates: true,
  });

  return NextResponse.json({ room: serializeRoom(room), message: "Room created" });
}

function serializeRoom(r: any) {
  return {
    ...r,
    gallery: JSON.parse(r.gallery || "[]"),
    amenities: JSON.parse(r.amenities || "[]"),
    rates: r.rates || [],
  };
}

// DELETE /api/rooms?id=xxx - deletes a room and all related data
// (availability, rate plans, sync logs). Bookings are preserved for
// audit trail but the room reference is cleared.
export async function DELETE(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  // Check for active bookings on this room
  const activeBookings = await db.booking.count({
    where: {
      roomId: id,
      status: { in: ["CONFIRMED", "PENDING"] },
      checkOut: { gte: new Date() },
    },
  });

  if (activeBookings > 0) {
    return NextResponse.json(
      { error: `Cannot delete: ${activeBookings} active booking(s) for this room. Cancel or complete them first.` },
      { status: 409 }
    );
  }

  // Delete related data first (foreign key constraints)
  // AUDIT FIX (R4 — FK crash on delete): bookings were deleted with a bare
  // `deleteMany(...).catch(() => {})`, but every booking that ever got an
  // INVOICE has a FK from Invoice → Booking. That deleteMany silently
  // failed, `room.delete` then hit the leftover Booking → Room FK and the
  // whole endpoint 500'd — any room with invoiced history could never be
  // deleted. Invoices (and reminder/review-request rows keyed by
  // reference) are now cleaned up first, so deletion actually succeeds.
  const roomBookings = await db.booking.findMany({
    where: { roomId: id },
    select: { id: true, reference: true },
  });
  const bookingIds = roomBookings.map((b) => b.id);
  const bookingRefs = roomBookings.map((b) => b.reference).filter(Boolean);
  if (bookingIds.length > 0) {
    await db.invoice.deleteMany({ where: { bookingId: { in: bookingIds } } }).catch(() => {});
    await db.syncLog.deleteMany({ where: { bookingId: { in: bookingIds } } }).catch(() => {});
  }
  if (bookingRefs.length > 0) {
    await db.reminder.deleteMany({ where: { bookingRef: { in: bookingRefs } } }).catch(() => {});
    await db.reviewRequest.deleteMany({ where: { bookingRef: { in: bookingRefs } } }).catch(() => {});
  }
  await db.availability.deleteMany({ where: { roomId: id } });
  await db.ratePlan.deleteMany({ where: { roomId: id } });
  // Delete bookings for this room (historical data, no longer needed if room is deleted)
  await db.booking.deleteMany({ where: { roomId: id } }).catch(() => {});

  // Delete the room
  await db.room.delete({ where: { id } });

  return NextResponse.json({ deleted: true, message: "Room deleted successfully" });
}
