#!/usr/bin/env python3
"""Fix checkout-funnel window, pooja-bookings pricing, waiting-list."""
import sys

def patch(path, old, new, label):
    src = open(path, encoding="utf-8").read()
    if old not in src:
        print(f"FAIL: {label} — old_str not found in {path}")
        sys.exit(1)
    open(path, "w", encoding="utf-8").write(src.replace(old, new, 1))
    print(f"OK: {label}")

# ── 1. checkout-funnel: match UTC-midnight checkOut + valid statuses ─────
patch(
    "/home/z/my-project/src/app/api/reviews/checkout-funnel/route.ts",
    """  const dryRun = req.nextUrl.searchParams.get("dryRun") === "1";
  const hoursParam = req.nextUrl.searchParams.get("hours");
  const hoursAgo = hoursParam ? parseFloat(hoursParam) : 2;

  // Calculate the checkout window: bookings that checked out ~2 hours ago
  // We use a 15-minute buffer so the cron can run every 15 min without
  // missing any bookings.
  const now = new Date();
  const windowStart = new Date(now.getTime() - hoursAgo * 60 * 60 * 1000 - 15 * 60 * 1000);
  const windowEnd = new Date(now.getTime() - hoursAgo * 60 * 60 * 1000);

  // Find bookings that checked out in this window and are CONFIRMED/COMPLETED
  const eligibleBookings = await db.booking.findMany({
    where: {
      checkOut: {
        gte: windowStart,
        lte: windowEnd,
      },
      status: { in: ["CONFIRMED", "COMPLETED"] },
    },
  });""",
    """  const dryRun = req.nextUrl.searchParams.get("dryRun") === "1";

  // AUDIT FIX (funnel could never fire):
  //  (a) checkOut is stored as a UTC MIDNIGHT (date-only) by every booking
  //      path, but the old filter looked for checkouts inside a 15-minute
  //      mid-day slice — a UTC midnight NEVER falls in it → 0 matches, 0
  //      review requests, forever.
  //  (b) "COMPLETED" is not a valid status (the schema uses CHECKED_OUT).
  // The window is now "checkOut falls on TODAY's UTC date" (the cron runs
  // 13:00 IST — 2h after the 11:00 IST checkout, as originally designed).
  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setUTCHours(0, 0, 0, 0);
  const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);

  const eligibleBookings = await db.booking.findMany({
    where: {
      checkOut: {
        gte: todayStart,
        lt: tomorrowStart,
      },
      status: { in: ["CONFIRMED", "CHECKED_IN", "CHECKED_OUT"] },
    },
  });""",
    "checkout-funnel window",
)

# ── 2. pooja-bookings: server-side price + date validation ───────────────
patch(
    "/home/z/my-project/src/app/api/pooja-bookings/route.ts",
    """  const { poojaId, poojaName, guestName, guestPhone, guestEmail, preferredDate, amount, notes } = parsed.data;
  const ref = generateRef("PB");
  const booking = await db.poojaBooking.create({
    data: {
      reference: ref,
      poojaId, poojaName,
      guestName, guestPhone, guestEmail: guestEmail || null,
      preferredDate: new Date(preferredDate),
      amount,
      notes: notes || null,
      status: "SCHEDULED",
    },
  });
  // Create reminder for pooja day
  const poojaDate = new Date(preferredDate);
  pooyaReminder(poojaDate, guestName, guestPhone, poojaName, ref);""",
    """  const { poojaId, poojaName, guestName, guestPhone, guestEmail, preferredDate, notes } = parsed.data;

  // AUDIT FIX (client-controlled amount): the pooja amount was stored
  // as-is from the client. The price now comes from the Pooja catalog row.
  const pooja = await db.pooja.findUnique({ where: { id: poojaId } });
  if (!pooja) {
    return NextResponse.json({ error: `Pooja ${poojaName} not found in the catalog` }, { status: 404 });
  }
  const amount = pooja.price ?? 0;

  // AUDIT FIX (invalid date → 500): validate the date before Date().
  const poojaDate = new Date(preferredDate);
  if (isNaN(poojaDate.getTime())) {
    return NextResponse.json({ error: "Invalid preferredDate" }, { status: 400 });
  }

  const ref = generateRef("PB");
  const booking = await db.poojaBooking.create({
    data: {
      reference: ref,
      poojaId, poojaName: pooja.name || poojaName,
      guestName, guestPhone, guestEmail: guestEmail || null,
      preferredDate: poojaDate,
      amount,
      notes: notes || null,
      status: "SCHEDULED",
    },
  });
  // Create reminder for pooja day (AUDIT FIX: was called without .catch —
  // a DB failure here was an unhandled rejection that could crash the route).
  pooyaReminder(poojaDate, guestName, guestPhone, pooja.name || poojaName, ref).catch(() => {});""",
    "pooja-bookings pricing",
)
# remove `amount` from destructuring? It's still in parsed.data — we shadow it above. Remove from destructure:
patch(
    "/home/z/my-project/src/app/api/pooja-bookings/route.ts",
    "const { poojaId, poojaName, guestName, guestPhone, guestEmail, preferredDate, amount, notes } = parsed.data;\n\n  // AUDIT FIX (client-controlled amount)",
    "const { poojaId, poojaName, guestName, guestPhone, guestEmail, preferredDate, notes } = parsed.data;\n\n  // AUDIT FIX (client-controlled amount)",
    "pooja destructure",
)

# ── 3. waiting-list: dedupe + validation + rate limit + atomic claim ─────
patch(
    "/home/z/my-project/src/app/api/waiting-list/route.ts",
    """import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";""",
    """import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";""",
    "waiting-list imports",
)
patch(
    "/home/z/my-project/src/app/api/waiting-list/route.ts",
    """  const { roomSlug, checkIn, checkOut, guestName, guestPhone, guestEmail, guests } = parsed.data;
  const entry = await db.waitingList.create({
    data: {
      roomSlug,
      checkIn: new Date(checkIn),
      checkOut: new Date(checkOut),
      guestName, guestPhone, guestEmail: guestEmail || null,
      guests: guests || 2,
    },
  });""",
    """  const { roomSlug, checkIn, checkOut, guestName, guestPhone, guestEmail, guests } = parsed.data;

  // AUDIT FIXES (2026-12): public POST had no rate limit, no date
  // validation (garbage → Prisma 500), and no dedupe (the same phone could
  // join the same dates N times, multiplying WhatsApp sends).
  const rl = await rateLimit(req, { window: 3600, max: 10, key: "waiting-list-join" });
  if (!rl.ok) {
    return NextResponse.json({ error: "Too many requests. Please try later." }, { status: 429 });
  }
  const ci = new Date(checkIn);
  const co = new Date(checkOut);
  if (isNaN(ci.getTime()) || isNaN(co.getTime()) || co <= ci) {
    return NextResponse.json({ error: "Invalid dates - check-out must be after check-in" }, { status: 400 });
  }
  const duplicate = await db.waitingList.findFirst({
    where: {
      guestPhone,
      roomSlug,
      status: { in: ["WAITING", "NOTIFIED"] },
      checkIn: { lt: co },
      checkOut: { gt: ci },
    },
  });
  if (duplicate) {
    return NextResponse.json({
      entry: duplicate,
      message: "You're already on the waiting list for these dates.",
    });
  }

  const entry = await db.waitingList.create({
    data: {
      roomSlug,
      checkIn: ci,
      checkOut: co,
      guestName, guestPhone, guestEmail: guestEmail || null,
      guests: guests || 2,
    },
  });""",
    "waiting-list POST",
)
patch(
    "/home/z/my-project/src/app/api/waiting-list/route.ts",
    """  const { roomSlug, checkIn, checkOut } = parsed.data;
  // Find the next person in line for this room/date range
  const next = await db.waitingList.findFirst({
    where: {
      roomSlug,
      status: "WAITING",
      checkIn: { lte: new Date(checkOut) },
      checkOut: { gte: new Date(checkIn) },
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
  });""",
    """  const { roomSlug, checkIn, checkOut } = parsed.data;

  // AUDIT FIX (2-hour expiry): NOTIFIED entries that never confirmed used to
  // sit forever with the slot effectively dead. Entries older than 2 hours
  // are expired first.
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await db.waitingList.updateMany({
    where: { status: "NOTIFIED", notifiedAt: { lt: twoHoursAgo } },
    data: { status: "EXPIRED" },
  }).catch(() => {});

  // Find the next person in line for this room/date range
  const candidates = await db.waitingList.findMany({
    where: {
      roomSlug,
      status: "WAITING",
      checkIn: { lte: new Date(checkOut) },
      checkOut: { gte: new Date(checkIn) },
    },
    orderBy: { createdAt: "asc" },
    take: 5,
  });
  // AUDIT FIX (notify race): findFirst-then-update let two concurrent
  // cancellation webhooks notify the SAME person twice (and skip person #2).
  // The claim is now an atomic conditional update — first caller wins.
  let next: typeof candidates[number] | null = null;
  for (const candidate of candidates) {
    const claimed = await db.waitingList.updateMany({
      where: { id: candidate.id, status: "WAITING" },
      data: { status: "NOTIFIED", notifiedAt: new Date() },
    });
    if (claimed.count > 0) {
      next = candidate;
      break;
    }
  }
  if (!next) {
    return NextResponse.json({ message: "No one on the waiting list for these dates" });
  }""",
    "waiting-list PATCH atomic",
)

print("ALL PATCHES APPLIED")
