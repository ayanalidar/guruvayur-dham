import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";

// GET /api/stats · dashboard stats
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const next7 = new Date(today);
  next7.setUTCDate(next7.getUTCDate() + 7);
  const next30 = new Date(today);
  next30.setUTCDate(next30.getUTCDate() + 30);

  const [
    totalRooms,
    activeBookings,
    arrivingToday,
    checkingOutToday,
    bookingsNext7,
    bookingsNext30,
    totalRevenue,
    channelStats,
    recentSyncs,
  ] = await Promise.all([
    db.room.count({ where: { active: true } }),
    db.booking.count({ where: { status: "CONFIRMED" } }),
    db.booking.count({ where: { checkIn: { gte: today, lt: new Date(today.getTime() + 24*60*60*1000) }, status: "CONFIRMED" } }),
    db.booking.count({ where: { checkOut: { gte: today, lt: new Date(today.getTime() + 24*60*60*1000) }, status: { in: ["CONFIRMED", "CHECKED_IN"] } } }),
    db.booking.count({ where: { checkIn: { gte: today, lt: next7 }, status: "CONFIRMED" } }),
    db.booking.count({ where: { checkIn: { gte: today, lt: next30 }, status: "CONFIRMED" } }),
    db.booking.aggregate({ _sum: { amount: true }, where: { status: { in: ["CONFIRMED", "CHECKED_IN", "CHECKED_OUT"] } } }),
    db.booking.groupBy({ by: ["source"], _count: true, _sum: { amount: true } }),
    db.syncLog.count({ where: { createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } } }),
  ]);

  // Live availability · count rooms available today
  // AUDIT FIX (R3 — 100% occupancy on an empty hotel): availability rows are
  // created lazily by booking paths — a room that was never booked on a
  // date has NO row, which the old sum treated as "0 units available",
  // showing 100% occupancy for a completely empty property. Missing rows
  // now default to the room's full totalUnits (the same semantics as
  // /api/availability and every booking path).
  const activeRoomRows = await db.room.findMany({
    where: { active: true },
    select: { id: true, slug: true, name: true, type: true, totalUnits: true },
  });
  const todayAv = await db.availability.findMany({
    where: { date: today, roomId: { in: activeRoomRows.map((r) => r.id) } },
    select: { roomId: true, available: true },
  });
  const availableByRoom = new Map(todayAv.map((a) => [a.roomId, a.available]));
  const liveAvailability = activeRoomRows
    .map((room) => ({ room, available: availableByRoom.get(room.id) ?? room.totalUnits }))
    .filter((a) => a.available > 0);
  const totalUnitsAvailable = activeRoomRows.reduce(
    (sum, room) => sum + (availableByRoom.get(room.id) ?? room.totalUnits),
    0,
  );
  const totalUnits = { _sum: { totalUnits: activeRoomRows.reduce((s, r) => s + r.totalUnits, 0) } };

  return NextResponse.json({
    totalRooms,
    activeBookings,
    arrivingToday,
    checkingOutToday,
    bookingsNext7,
    bookingsNext30,
    totalRevenue: totalRevenue._sum.amount || 0,
    channelStats: channelStats.map((c) => ({
      source: c.source,
      count: c._count,
      revenue: c._sum.amount || 0,
    })),
    recentSyncs,
    liveAvailability: {
      totalUnitsAvailable,
      totalUnits: totalUnits._sum.totalUnits || 0,
      occupancyRate: totalUnits._sum.totalUnits
        ? Math.round(((totalUnits._sum.totalUnits - totalUnitsAvailable) / totalUnits._sum.totalUnits) * 100)
        : 0,
      rooms: liveAvailability,
    },
  });
}
