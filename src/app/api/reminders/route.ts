import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { getSetting } from "@/lib/settings";
import { processDueReminders, sendWhatsApp } from "@/lib/notify";
import { safeJsonBody } from "@/lib/api-safe";

const ReminderTypeEnum = z.enum([
  "CHECK_IN",
  "CHECK_OUT",
  "POOJA",
  "DARSHAN",
  "PAYMENT",
  "OTHER",
]);

const ReminderChannelEnum = z.enum([
  "WHATSAPP",
  "SMS",
  "EMAIL",
  "PUSH",
]);

const CreateReminderSchema = z.object({
  type: ReminderTypeEnum,
  bookingRef: z.string().min(1).max(100),
  guestName: z.string().min(1).max(200),
  guestPhone: z.string().min(1).max(30),
  message: z.string().min(1),
  scheduledFor: z.string().min(1),
  channel: ReminderChannelEnum.optional(),
});

const MarkReminderSentSchema = z.object({
  id: z.string().min(1),
});

// GET /api/reminders · list pending reminders
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const sent = req.nextUrl.searchParams.get("sent") === "true";
  const where: any = {};
  if (req.nextUrl.searchParams.get("sent") !== null) where.sent = sent;
  const reminders = await db.reminder.findMany({
    where,
    orderBy: { scheduledFor: "asc" },
    take: 100,
  });
  return NextResponse.json({ reminders });
}

// POST /api/reminders · create a reminder
export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = CreateReminderSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { type, bookingRef, guestName, guestPhone, message, scheduledFor, channel } = parsed.data;
  const reminder = await db.reminder.create({
    data: {
      type, bookingRef, guestName, guestPhone, message,
      scheduledFor: new Date(scheduledFor),
      channel: channel || "WHATSAPP",
    },
  });
  return NextResponse.json({ reminder });
}

// PATCH /api/reminders · send one reminder NOW and mark it sent only on
// real delivery (previously this stamped sent=true and logged a "SENT"
// notification without anything ever being delivered).
export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = MarkReminderSentSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { id } = parsed.data;
  const reminder = await db.reminder.findUnique({ where: { id } });
  if (!reminder) return NextResponse.json({ error: "Reminder not found" }, { status: 404 });

  const sent = await sendWhatsApp(reminder.guestPhone, reminder.message);
  await db.reminder.update({
    where: { id },
    data: sent ? { sent: true, sentAt: new Date() } : { sent: false },
  });
  await db.notification.create({
    data: {
      type: reminder.channel,
      recipient: reminder.guestPhone,
      body: reminder.message,
      status: sent ? "SENT" : "FAILED",
      sentAt: sent ? new Date() : null,
      relatedRef: reminder.bookingRef,
    },
  });
  if (!sent) {
    return NextResponse.json(
      { error: "Could not deliver the reminder (WhatsApp not configured or send failed). It stays pending and will retry on the next cron run." },
      { status: 502 }
    );
  }
  return NextResponse.json({ reminder });
}

// PUT /api/reminders/process · process all due reminders (called by cron).
// CRON_SECRET-protected - prevents anyone from triggering mass WhatsApp sends.
// Secret can be set in .env or via the admin Settings UI (encrypted Setting
// table) - read at runtime via getSetting().
//
// AUDIT FIX (phantom sends): this loop used to mark every due reminder SENT
// and write "SENT" notification rows WITHOUT dispatching anything — every
// guest reminder ever scheduled was silently discarded while the DB claimed
// it went out. It now really sends (WhatsApp via Meta Cloud API) and only
// marks sent=true on success; failures stay pending for the next run.
export async function PUT(req: NextRequest) {
  // CRON_SECRET check - fail-closed.
  const cronSecret = await getSetting("CRON_SECRET");
  if (!cronSecret) {
    return NextResponse.json(
      { error: "Server misconfiguration: CRON_SECRET not set. Reminder processing disabled." },
      { status: 503 }
    );
  }
  const authHeader = req.headers.get("authorization") || "";
  const queryKey = req.nextUrl.searchParams.get("key") || "";
  if (authHeader !== `Bearer ${cronSecret}` && queryKey !== cronSecret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const result = await processDueReminders();
  return NextResponse.json(result);
}
