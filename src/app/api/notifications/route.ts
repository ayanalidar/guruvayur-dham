import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { dispatchNotification } from "@/lib/notify";
import { safeJsonBody } from "@/lib/api-safe";

const NotificationTypeEnum = z.enum(["SMS", "EMAIL", "WHATSAPP", "PUSH"]);

const CreateNotificationSchema = z.object({
  type: NotificationTypeEnum,
  recipient: z.string().min(1).max(200),
  subject: z.string().max(500).optional(),
  body: z.string().min(1),
  relatedRef: z.string().max(100).optional(),
});

const BulkNotificationSchema = z.object({
  template: z.string().min(1),
  recipients: z.array(z.union([z.string(), z.object({ phone: z.string(), name: z.string().optional() })])).min(1),
  type: NotificationTypeEnum.optional(),
});

// GET /api/notifications · list all notifications (SMS/Email/WhatsApp log)
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const type = req.nextUrl.searchParams.get("type");
  const where: any = {};
  if (type) where.type = type;
  const notifications = await db.notification.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return NextResponse.json({ notifications });
}

// POST /api/notifications · manually send a notification (simulated)
// body: { type: "SMS"|"EMAIL"|"WHATSAPP", recipient, subject?, body }
export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = CreateNotificationSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { type, recipient, subject, body } = parsed.data;
  // AUDIT FIX (phantom send): the row was created as "SENT" with nothing
  // dispatched. It is now created QUEUED and actually sent; the status
  // reflects the real result.
  const notif = await db.notification.create({
    data: {
      type, recipient, subject: subject || null, body,
      status: "QUEUED",
    },
  });
  const sent = await dispatchNotification(notif.id);
  const refreshed = sent
    ? await db.notification.findUnique({ where: { id: notif.id } })
    : notif;
  return NextResponse.json({
    notification: refreshed,
    message: sent
      ? `${type} sent to ${recipient}`
      : `${type} QUEUED for ${recipient} (transport not configured or failed — cron will retry emails)`,
  });
}

// PUT /api/notifications · bulk send (e.g., festival alert to all subscribers)
// body: { template, recipients: [...] }
export async function PUT(req: NextRequest) {
  const { error } = await requireStaff(req, ["MANAGER"]);
  if (error) return error;

  const parsed = BulkNotificationSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { template, recipients, type = "WHATSAPP" } = parsed.data;
  // AUDIT FIX (phantom bulk send): festival alerts were bulk-marked SENT
  // without any delivery. Rows are now QUEUED and dispatched for real; the
  // per-recipient status reflects the actual outcome.
  const results: Array<{ id: string; recipient: string; status: string }> = [];
  for (const r of recipients) {
    const notif = await db.notification.create({
      data: {
        type,
        recipient: typeof r === "string" ? r : r.phone,
        body: template.replace("{name}", typeof r === "string" ? "Guest" : (r.name || "Guest")),
        status: "QUEUED",
      },
    });
    const sent = await dispatchNotification(notif.id);
    results.push({
      id: notif.id,
      recipient: notif.recipient,
      status: sent ? "SENT" : "QUEUED",
    });
  }
  const sentCount = results.filter((r) => r.status === "SENT").length;
  return NextResponse.json({ sent: sentCount, queued: results.length - sentCount, notifications: results });
}
