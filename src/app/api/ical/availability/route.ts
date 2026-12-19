import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { db } from "@/lib/db";
import { ROOMS, SITE } from "@/lib/site-data";

export const dynamic = "force-dynamic";

/**
 * GET /api/ical/availability
 * GET /api/ical/availability?room=deluxe-room
 *
 * Generates an iCal feed of BLOCKED dates for OTA extranet import.
 *
 * OTAs (Booking.com, Agoda, Airbnb, Expedia) import this URL into their
 * extranet calendar → they see which dates are blocked → they don't sell
 * rooms that are already booked → prevents overbooking.
 *
 * AUDIT FIX (R3 — multi-unit semantics): the feed used to export ONE
 * VEVENT PER BOOKING for the whole room type (or the whole property in the
 * default combined feed). For a 15-room property, a single 1-room booking
 * told Booking.com/Agoda/Airbnb "SOLD OUT" while 14 units were still free
 * — lost OTA revenue on every booking. The feed now exports a date as
 * blocked ONLY when that room type's availability for the date is
 * actually ZERO (missing availability row = fully available = not
 * blocked). Consecutive sold-out dates are merged into one VEVENT.
 *
 * The combined feed (no ?room param) blocks a date only when EVERY active
 * room type is sold out that date (true property-wide sold-out).
 *
 * UIDs are stable hashes of (room, range) — OTAs match on UID to update
 * blocks across re-imports, and no booking reference is leaked.
 */

const FEED_HORIZON_DAYS = 180;

export async function GET(req: NextRequest) {
  const slug = req.nextUrl.searchParams.get("room");

  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const rooms = slug
    ? [await db.room.findUnique({ where: { slug } })]
    : await db.room.findMany({ where: { active: true } });

  if (slug && !rooms[0]) {
    return new NextResponse("Room not found", { status: 404 });
  }
  const activeRooms = rooms.filter(Boolean) as NonNullable<typeof rooms[number]>[];
  if (activeRooms.length === 0) {
    return new NextResponse("No rooms found", { status: 404 });
  }

  const horizonEnd = new Date(todayStart.getTime() + FEED_HORIZON_DAYS * 24 * 60 * 60 * 1000);

  // Collect per-room availability rows in the horizon window.
  const availabilityRows = await db.availability.findMany({
    where: {
      roomId: { in: activeRooms.map((r) => r.id) },
      date: { gte: todayStart, lt: horizonEnd },
    },
    select: { roomId: true, date: true, available: true },
  });

  // soldOutByRoom: roomId -> Set of ISO dates with available <= 0
  const soldOutByRoom = new Map<string, Set<string>>();
  for (const row of availabilityRows) {
    if ((row.available ?? 1) <= 0) {
      const key = row.roomId;
      if (!soldOutByRoom.has(key)) soldOutByRoom.set(key, new Set());
      soldOutByRoom.get(key)!.add(row.date.toISOString().slice(0, 10));
    }
  }

  // Build per-room blocked date sets; for the combined feed a date is
  // blocked only when ALL active room types are sold out.
  const blockedSets: Array<{ label: string; dates: Set<string> }> = [];
  if (slug) {
    const room = activeRooms[0];
    blockedSets.push({
      label: room.slug,
      dates: soldOutByRoom.get(room.id) || new Set<string>(),
    });
  } else {
    const allDates = new Set<string>();
    for (const set of soldOutByRoom.values()) {
      for (const d of set) allDates.add(d);
    }
    const propertyWide = new Set<string>();
    for (const d of allDates) {
      const everyRoomSoldOut = activeRooms.every(
        (room) => (soldOutByRoom.get(room.id) || new Set<string>()).has(d),
      );
      if (everyRoomSoldOut) propertyWide.add(d);
    }
    blockedSets.push({ label: "property", dates: propertyWide });
  }

  const now = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  const events: string[] = [];
  for (const { label, dates } of blockedSets) {
    if (dates.size === 0) continue;
    // Merge consecutive dates into ranges.
    const sorted = Array.from(dates).sort();
    let rangeStart: string | null = null;
    let prevTime: number | null = null;
    const flush = (endISO: string) => {
      if (!rangeStart) return;
      const dtStart = rangeStart.replace(/-/g, "");
      // DTEND is exclusive: the day AFTER the last blocked night.
      const endExclusive = new Date(new Date(endISO).getTime() + 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10)
        .replace(/-/g, "");
      const uidHash = crypto
        .createHash("sha1")
        .update(`${label}:${rangeStart}:${endISO}`)
        .digest("hex")
        .slice(0, 20);
      events.push(
        `BEGIN:VEVENT
UID:blocked-${uidHash}@${SITE.domain}
DTSTAMP:${now}
DTSTART;VALUE=DATE:${dtStart}
DTEND;VALUE=DATE:${endExclusive}
SUMMARY:Sold Out
DESCRIPTION:Not available
END:VEVENT`,
      );
      rangeStart = null;
      prevTime = null;
    };
    for (const iso of sorted) {
      const t = new Date(iso).getTime();
      if (rangeStart && prevTime !== null && t - prevTime === 24 * 60 * 60 * 1000) {
        prevTime = t; // extend the current range
      } else {
        flush(sorted[sorted.indexOf(iso) - 1] || iso);
        rangeStart = iso;
        prevTime = t;
      }
    }
    flush(sorted[sorted.length - 1]);
  }

  const calendarName = slug
    ? `${SITE.name} - ${ROOMS.find((r) => r.slug === slug)?.name || slug}`
    : `${SITE.name} - Sold Out Dates (all room types)`;

  const ical = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//${SITE.name}//Availability//EN
X-WR-CALNAME:${calendarName}
X-WR-TIMEZONE:Asia/Kolkata
CALSCALE:GREGORIAN
METHOD:PUBLISH
${events.join("\r\n")}
END:VCALENDAR`;

  return new NextResponse(ical, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `inline; filename="${slug || "availability"}.ics"`,
      "Cache-Control": "no-store, no-cache, must-revalidate",
    },
  });
}
