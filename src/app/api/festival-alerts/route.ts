import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";

// AUDIT FIX: public POST had no schema and no rate limit — unbounded
// guestName/phone/festivals strings (DB bloat, spam queue pollution).
const CreateFestivalAlertSchema = z.object({
  guestName: z.string().min(1).max(200),
  guestPhone: z.string().min(1).max(30),
  guestEmail: z.string().email().max(200).optional(),
  festivals: z.array(z.string().max(100)).max(20).default([]),
  notifyDays: z.string().max(50).optional(),
});

// GET /api/festival-alerts · list opt-ins
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const alerts = await db.festivalAlert.findMany({ orderBy: { createdAt: "desc" } });
  return NextResponse.json({ alerts: alerts.map(a => ({ ...a, festivals: JSON.parse(a.festivals) })) });
}

// POST /api/festival-alerts · opt in to festival alerts
export async function POST(req: NextRequest) {
  const rl = await rateLimit(req, { window: 3600, max: 5, key: "festival-alerts" });
  if (!rl.ok) return NextResponse.json({ error: "Too many requests. Please try later." }, { status: 429 });

  const parsed = CreateFestivalAlertSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  }
  const body = parsed.data;
  const alert = await db.festivalAlert.create({
    data: {
      guestName: body.guestName,
      guestPhone: body.guestPhone,
      guestEmail: body.guestEmail || null,
      festivals: JSON.stringify(body.festivals || []),
      notifyDays: body.notifyDays || "30,7,1",
    },
  });
  // Send confirmation notification
  await db.notification.create({
    data: {
      type: "WHATSAPP",
      recipient: body.guestPhone,
      body: `You're now subscribed to festival alerts for: ${(body.festivals || []).join(", ")}. We'll notify you 30, 7, and 1 day(s) before each festival with room availability and booking links.`,
      status: "QUEUED",
    },
  });
  return NextResponse.json({ alert, message: "Subscribed to festival alerts" });
}
