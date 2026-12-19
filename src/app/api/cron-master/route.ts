import { NextRequest, NextResponse } from "next/server";
import { getSetting } from "@/lib/settings";
import { processQueuedNotifications } from "@/lib/notify";

export const dynamic = "force-dynamic";

/**
 * GET /api/cron-master
 *
 * Master cron job — runs ONCE daily on Vercel free plan.
 * Tasks:
 *   1. iCal import (sync OTA bookings)
 *   2. Review funnel (send WhatsApp review requests after check-out)
 *   3. Due reminders (actually dispatch check-in/darshan/check-out reminders)
 *   4. Queued-email retry (booking confirmations / refund alerts that failed)
 *
 * Scheduled at 7:30 AM UTC = 1:00 PM IST (2 hours after 11 AM check-out).
 *
 * Vercel free plan allows max 2 crons, each max once/day.
 * We consolidated into 1 cron to stay within limits.
 *
 * For MORE FREQUENT runs (every 10/15 min), use external free cron:
 *   - cron-job.org (free, unlimited)
 *   - GitHub Actions (free, 5-min minimum)
 *
 * AUDIT FIX (fail-open): auth was only applied `if (process.env.CRON_SECRET)`
 * was set — with the secret stored ONLY in the encrypted Setting table (as
 * the admin UI encourages), this endpoint was completely UNAUTHENTICATED and
 * anyone could trigger OTA imports. It now reads the secret via getSetting()
 * (DB first, env fallback) and fails CLOSED (503) when unset — the same
 * trust model as /api/reminders and /api/reviews/checkout-funnel.
 */

export async function GET(req: NextRequest) {
  const startTime = Date.now();

  const cronSecret = await getSetting("CRON_SECRET");
  if (!cronSecret) {
    return NextResponse.json(
      { error: "Server misconfiguration: CRON_SECRET not set. Cron disabled." },
      { status: 503 },
    );
  }
  const authHeader = req.headers.get("authorization") || "";
  const queryKey = req.nextUrl.searchParams.get("key") || "";
  if (authHeader !== `Bearer ${cronSecret}` && queryKey !== cronSecret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const results: any = { timestamp: new Date().toISOString(), tasks: [] };

  // ===== TASK 1: iCal Import =====
  // AUDIT FIX: this sub-request never forwarded the Bearer token, so even
  // legit cron runs got a 401 from /api/ical/import (also CRON_SECRET-gated)
  // and OTA sync NEVER actually ran from cron.
  try {
    const icalRes = await fetch(new URL("/api/ical/import", req.url), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: authHeader || `Bearer ${cronSecret}`,
      },
      body: JSON.stringify({}),
    });
    const icalData = await icalRes.json().catch(() => ({}));
    results.tasks.push({
      task: "ical-import",
      status: icalRes.ok ? "ok" : "error",
      imported: icalData.totalImported || 0,
      skipped: icalData.totalSkipped || 0,
    });
  } catch (e: any) {
    results.tasks.push({ task: "ical-import", status: "error", error: e?.message });
  }

  // ===== TASK 2: Review Funnel =====
  try {
    const reviewRes = await fetch(new URL("/api/reviews/checkout-funnel", req.url), {
      method: "POST",
      headers: { "Content-Type": "application/json", authorization: authHeader || `Bearer ${cronSecret}` },
    });
    const reviewData = await reviewRes.json().catch(() => ({}));
    results.tasks.push({
      task: "review-funnel",
      status: reviewRes.ok ? "ok" : "error",
      sent: reviewData.sent || 0,
      message: reviewData.message || "",
    });
  } catch (e: any) {
    results.tasks.push({ task: "review-funnel", status: "error", error: e?.message });
  }

  // ===== TASK 3: Due reminders (AUDIT FIX — previously never dispatched) =====
  try {
    const remindersRes = await fetch(new URL("/api/reminders", req.url), {
      method: "PUT",
      headers: { authorization: authHeader || `Bearer ${cronSecret}` },
    });
    const remindersData = await remindersRes.json().catch(() => ({}));
    results.tasks.push({
      task: "reminders",
      status: remindersRes.ok ? "ok" : "error",
      due: remindersData.due || 0,
      sent: remindersData.sent || 0,
      failed: remindersData.failed || 0,
    });
  } catch (e: any) {
    results.tasks.push({ task: "reminders", status: "error", error: e?.message });
  }

  // ===== TASK 4: Queued-email retry (AUDIT FIX — dead-letter rescue) =====
  try {
    const notifications = await processQueuedNotifications();
    results.tasks.push({
      task: "queued-emails",
      status: "ok",
      attempted: notifications.attempted,
      sent: notifications.sent,
    });
  } catch (e: any) {
    results.tasks.push({ task: "queued-emails", status: "error", error: e?.message });
  }

  results.duration = `${Date.now() - startTime}ms`;
  return NextResponse.json(results);
}
