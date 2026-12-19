import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";

const CreateWaitingListSchema = z.object({
  roomSlug: z.string().min(1).max(200),
  checkIn: z.string().min(1),
  checkOut: z.string().min(1),
  guestName: z.string().min(1).max(200),
  guestPhone: z.string().min(1).max(30),
  guestEmail: z.string().email().optional(),
  guests: z.coerce.number().int().min(1).optional(),
});

const NotifyWaitingListSchema = z.object({
  roomSlug: z.string().min(1).max(200),
  checkIn: z.string().min(1),
  checkOut: z.string().min(1),
});

/** Safely parse the request body as JSON (a non-JSON body must 400, not 500). */
async function safeJsonBody(req: NextRequest): Promise<any | null> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

// GET /api/waiting-list · list all waitlist entries
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const status = req.nextUrl.searchParams.get("status");
  const where: any = {};
  if (status) where.status = status;
  const entries = await db.waitingList.findMany({ take: 1000,
    where,
    orderBy: { createdAt: "desc" },
  });
  return NextResponse.json({ entries });
}

// POST /api/waiting-list · join waitlist
// AUDIT FIX (R3): this public write had NO rate limit (every other public
// write is throttled) — anyone could spam unbounded WaitingList +
// Notification rows.
export async function POST(req: NextRequest) {
  const rl = await rateLimit(req, { window: 3600, max: 5, key: "waiting-list-join" });
  if (!rl.ok) {
    return NextResponse.json(
      { error: "Too many waitlist requests. Please try again later." },
      { status: 429 }
    );
  }
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = CreateWaitingListSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { roomSlug, checkIn, checkOut, guestName, guestPhone, guestEmail, guests } = parsed.data;
  // AUDIT FIX (R5): "whenever" or any non-date string sailed past
  // z.string().min(1) and Invalid Dates crashed Prisma with a 500 on this
  // PUBLIC endpoint. Validate parseability and ordering first.
  const ci = new Date(checkIn);
  const co = new Date(checkOut);
  if (isNaN(ci.getTime()) || isNaN(co.getTime())) {
    return NextResponse.json({ error: "Invalid check-in/check-out date" }, { status: 400 });
  }
  if (co <= ci) {
    return NextResponse.json({ error: "Check-out must be after check-in" }, { status: 400 });
  }
  const entry = await db.waitingList.create({
    data: {
      roomSlug,
      checkIn: ci,
      checkOut: co,
      guestName, guestPhone, guestEmail: guestEmail || null,
      guests: guests || 2,
    },
  });
  // Create notification log
  await db.notification.create({
    data: {
      type: "WHATSAPP",
      recipient: guestPhone,
      body: `You've been added to the waiting list for ${roomSlug} (${new Date(checkIn).toLocaleDateString()} → ${new Date(checkOut).toLocaleDateString()}). We'll notify you immediately if a room becomes available.`,
      status: "QUEUED",
      relatedRef: `WL-${entry.id.slice(-6)}`,
    },
  });
  return NextResponse.json({ entry, message: "Added to waiting list. We'll WhatsApp you if a room opens up." });
}

// PATCH /api/waiting-list · notify next person in waitlist (when cancellation happens)
// body: { roomSlug, checkIn, checkOut }
export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = NotifyWaitingListSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { roomSlug, checkIn, checkOut } = parsed.data;
  // Find the next person in line for this room/date range.
  // AUDIT FIX (R5): the old lte/gte overlap matched entries that merely
  // TOUCH the freed range (entry.checkIn === freed.checkOut with no shared
  // night) — over-notifying guests about dates that don't fit them. A
  // freed night [checkIn, checkOut) overlaps an entry's stay
  // [entry.checkIn, entry.checkOut) iff entry.checkIn < checkOut AND
  // entry.checkOut > checkIn (strict inequality — hotel nights are
  // half-open intervals).
  const next = await db.waitingList.findFirst({
    where: {
      roomSlug,
      status: "WAITING",
      checkIn: { lt: new Date(checkOut) },
      checkOut: { gt: new Date(checkIn) },
    },
    orderBy: { createdAt: "asc" },
  });
  if (!next) {
    return NextResponse.json({ message: "No one on the waiting list for these dates" });
  }
  // Mark as notified
  await db.waitingList.update({
    where: { id: next.id },
    data: { status: "NOTIFIED", notifiedAt: new Date() },
  });
  // Send notification
  await db.notification.create({
    data: {
      type: "WHATSAPP",
      recipient: next.guestPhone,
      body: `Good news! A ${roomSlug} room just became available for ${new Date(checkIn).toLocaleDateString()} → ${new Date(checkOut).toLocaleDateString()}. You have 2 hours to confirm. Reply YES to book.`,
      status: "QUEUED",
      relatedRef: `WL-${next.id.slice(-6)}`,
    },
  });
  return NextResponse.json({ notified: next, message: `Notified ${next.guestName} · they have 2 hours to confirm` });
}
