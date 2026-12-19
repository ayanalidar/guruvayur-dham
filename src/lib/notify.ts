/**
 * Shared notification dispatch (WhatsApp / Email) + QUEUED-notification
 * processor.
 *
 * Why this exists (audit 2026-12): notification rows all over the codebase
 * were written with status "SENT" or "QUEUED" but NOTHING ever delivered
 * them — reminders were marked SENT without sending, password-reset emails
 * sat forever in QUEUED, refund-failure alerts were never delivered, and
 * booking-confirmation email failures were invisible.
 *
 * Central helpers:
 *   - sendWhatsApp(to, message)        → real Meta Cloud API send (or false)
 *   - sendTransactionalEmail(...)      → Hostinger Mail API, SMTP fallback
 *   - dispatchNotification(row)        → sends one Notification row, updates
 *                                        its status honestly (SENT/QUEUED)
 *   - processQueuedNotifications()     → cron-friendly retry pass over
 *                                        QUEUED EMAIL rows (24h window)
 *   - processDueReminders()            → actually sends due reminders and
 *                                        only marks sent=true on success
 */

import { db } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { sendEmailViaHostinger, isHostingerMailConfigured, escapeHtmlForEmail } from "@/lib/email";
import { withRetry } from "@/lib/retry";

/* =====================================================================
 *  WhatsApp (Meta Cloud API)
 * ===================================================================== */

export async function sendWhatsApp(to: string, message: string): Promise<boolean> {
  const token = await getSetting("WHATSAPP_ACCESS_TOKEN");
  const phoneNumberId = await getSetting("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneNumberId) return false; // not configured

  const formattedPhone = (to || "").replace(/[^0-9]/g, "");
  if (formattedPhone.length < 10) return false;

  try {
    const res = await withRetry(
      () =>
        fetch(`https://graph.facebook.com/v18.0/${phoneNumberId}/messages`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            to: formattedPhone,
            type: "text",
            text: { body: message },
          }),
        }),
      { maxRetries: 2, circuitBreakerKey: "whatsapp", timeoutMs: 15_000 },
    );
    return res.ok;
  } catch {
    return false;
  }
}

/* =====================================================================
 *  Transactional email (Hostinger Mail API → SMTP fallback)
 * ===================================================================== */

export interface TransactionalEmailInput {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
  bcc?: string[];
  attachments?: Array<{ filename: string; contentType: string; content: string }>;
}

/**
 * Send an email via Hostinger Mail (preferred) or SMTP (fallback).
 * Returns true only when at least one transport accepted the message.
 */
export async function sendTransactionalEmail(input: TransactionalEmailInput): Promise<boolean> {
  // ── Path 1: Hostinger Mail API ─────────────────────────────────────
  if (await isHostingerMailConfigured()) {
    try {
      const result = await sendEmailViaHostinger({
        to: input.to,
        bcc: input.bcc,
        subject: input.subject,
        text: input.text,
        html: input.html || `${escapeHtmlForEmail(input.text).replace(/\n/g, "<br>")}`,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      });
      if (result.ok) return true;
      console.error("[notify] Hostinger mail send failed:", result.message);
    } catch (e: any) {
      console.error("[notify] Hostinger mail send threw:", e?.message || e);
    }
  }

  // ── Path 2: SMTP via nodemailer (fallback) ─────────────────────────
  const smtpHost = await getSetting("SMTP_HOST");
  const smtpUser = await getSetting("SMTP_USER");
  const smtpPass = await getSetting("SMTP_PASS");
  if (!smtpHost || !smtpUser || !smtpPass) return false;

  try {
    const nodemailer = (await import("nodemailer" as string).catch(() => null)) as any;
    if (!nodemailer) return false;
    const fromEmail = (await getSetting("FROM_EMAIL")) || "bookings@guruvayurdham.co.in";
    const smtpPortStr = await getSetting("SMTP_PORT");
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: parseInt(smtpPortStr || "587"),
      secure: smtpPortStr === "465",
      auth: { user: smtpUser, pass: smtpPass },
    });
    await transporter.sendMail({
      from: `"Guruvayur Dham" <${fromEmail}>`,
      to: Array.isArray(input.to) ? input.to.join(", ") : input.to,
      bcc: input.bcc?.join(", "),
      subject: input.subject,
      text: input.text,
      html: input.html || input.text,
      ...(input.attachments?.length
        ? {
            attachments: input.attachments.map((a) => ({
              filename: a.filename,
              content: Buffer.from(a.content, "base64"),
            })),
          }
        : {}),
    });
    return true;
  } catch (e: any) {
    console.error("[notify] SMTP send failed:", e?.message || e);
    return false;
  }
}

/* =====================================================================
 *  Dispatch a Notification row (by id) via the right transport
 * ===================================================================== */

/**
 * Sends one Notification row. Marks the row:
 *   - SENT    → delivery transport accepted it
 *   - QUEUED  → left as-is (transient failure; cron retries within 24h)
 *   - FAILED  → permanently undeliverable (no recipient / channel unsupported)
 * Returns true when sent.
 */
export async function dispatchNotification(notificationId: string): Promise<boolean> {
  const row = await db.notification.findUnique({ where: { id: notificationId } });
  if (!row) return false;

  // EMAIL transport
  if (row.type === "EMAIL") {
    if (!row.recipient || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(row.recipient)) {
      await db.notification.update({
        where: { id: row.id },
        data: { status: "FAILED" },
      }).catch(() => {});
      return false;
    }
    const ok = await sendTransactionalEmail({
      to: row.recipient,
      subject: row.subject || "Guruvayur Dham",
      text: row.body,
    });
    if (ok) {
      await db.notification.update({
        where: { id: row.id },
        data: { status: "SENT", sentAt: new Date() },
      }).catch(() => {});
    }
    // on failure: leave QUEUED for the retry pass
    return ok;
  }

  // WHATSAPP transport
  if (row.type === "WHATSAPP") {
    const ok = await sendWhatsApp(row.recipient, row.body);
    if (ok) {
      await db.notification.update({
        where: { id: row.id },
        data: { status: "SENT", sentAt: new Date() },
      }).catch(() => {});
      return ok;
    }
    // WhatsApp not configured / send failed → leave QUEUED (retryable)
    return false;
  }

  // SMS / TELEGRAM / PUSH — no transport configured; mark FAILED honestly
  // instead of pretending it was sent.
  await db.notification.update({
    where: { id: row.id },
    data: { status: "FAILED" },
  }).catch(() => {});
  return false;
}

/* =====================================================================
 *  Cron: retry QUEUED EMAIL notifications
 * ===================================================================== */

/**
 * Retry pass over QUEUED EMAIL notifications created in the last 24h.
 * Called by /api/cron-master (daily). Bounded: 25 rows per run so a
 * large backlog can't blow the serverless execution budget.
 */
export async function processQueuedNotifications(): Promise<{ attempted: number; sent: number }> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await db.notification.findMany({
    where: { status: "QUEUED", type: "EMAIL", createdAt: { gte: cutoff } },
    orderBy: { createdAt: "asc" },
    take: 25,
  });

  let sent = 0;
  for (const row of rows) {
    try {
      const ok = await dispatchNotification(row.id);
      if (ok) sent++;
    } catch (e: any) {
      console.error(`[notify] retry of ${row.id} failed:`, e?.message || e);
    }
  }
  return { attempted: rows.length, sent };
}

/* =====================================================================
 *  Cron: actually send due reminders
 * ===================================================================== */

/**
 * Sends due (unsent, scheduledFor <= now) reminders through their channel.
 * Only marks sent=true when the transport accepted the message —
 * previously these were marked SENT with zero delivery.
 */
export async function processDueReminders(): Promise<{
  due: number;
  sent: number;
  failed: number;
}> {
  const now = new Date();
  const due = await db.reminder.findMany({
    where: { sent: false, scheduledFor: { lte: now } },
    orderBy: { scheduledFor: "asc" },
    take: 50,
  });

  let sentCount = 0;
  let failedCount = 0;
  for (const r of due) {
    try {
      let ok = false;
      if (r.channel === "WHATSAPP") {
        ok = await sendWhatsApp(r.guestPhone, r.message);
      } else if (r.channel === "EMAIL") {
        // Reminder rows only store a phone — email reminders can't be
        // delivered without an address. Mark FAILED (not SENT).
        ok = false;
      } else {
        // SMS / PUSH — no transport; mark FAILED honestly.
        ok = false;
      }

      if (ok) {
        await db.reminder.update({
          where: { id: r.id },
          data: { sent: true, sentAt: new Date() },
        });
        await db.notification.create({
          data: {
            type: r.channel,
            recipient: r.guestPhone,
            body: r.message,
            status: "SENT",
            sentAt: new Date(),
            relatedRef: r.bookingRef,
          },
        }).catch(() => {});
        sentCount++;
      } else {
        // Leave unsent so the next cron run retries WhatsApp reminders.
        failedCount++;
      }
    } catch (e: any) {
      console.error(`[notify] reminder ${r.id} dispatch failed:`, e?.message || e);
      failedCount++;
    }
  }
  return { due: due.length, sent: sentCount, failed: failedCount };
}
