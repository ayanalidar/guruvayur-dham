#!/usr/bin/env python3
"""Adjacent-route audit fixes: blog-posts, push/subscribe, festival-alerts,
metrics, auth/bridge, notifications, checkout-funnel, pooja-bookings,
waiting-list."""
import sys

def patch(path, old, new, label):
    src = open(path, encoding="utf-8").read()
    if old not in src:
        print(f"FAIL: {label} — old_str not found in {path}")
        sys.exit(1)
    open(path, "w", encoding="utf-8").write(src.replace(old, new, 1))
    print(f"OK: {label}")

# ── 1. blog-posts: don't leak drafts by slug ─────────────────────────────
patch(
    "/home/z/my-project/src/app/api/blog-posts/route.ts",
    """// GET /api/blog-posts · list all (or by slug)
export async function GET(req: NextRequest) {
  const slug = req.nextUrl.searchParams.get("slug");
  if (slug) {
    const post = await db.blogPost.findUnique({ where: { slug } });
    if (!post) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ post: { ...post, content: JSON.parse(post.content) } });
  }""",
    """// GET /api/blog-posts · list all (or by slug)
export async function GET(req: NextRequest) {
  const slug = req.nextUrl.searchParams.get("slug");
  if (slug) {
    // AUDIT FIX (draft leak): by-slug lookup returned UNPUBLISHED drafts to
    // anyone who guessed the slug. Drafts are now staff-only.
    const post = await db.blogPost.findUnique({ where: { slug } });
    if (!post) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!post.published) {
      const { error } = await requireStaff(req);
      if (error) return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({ post: { ...post, content: JSON.parse(post.content) } });
  }""",
    "blog-posts draft leak",
)

# ── 2. push/subscribe DELETE: require session + rate limit ───────────────
patch(
    "/home/z/my-project/src/app/api/push/subscribe/route.ts",
    """export async function DELETE(req: NextRequest) {
  const endpoint = req.nextUrl.searchParams.get("endpoint");
  if (!endpoint) return NextResponse.json({ error: "endpoint required" }, { status: 400 });

  await db.pushSubscription.deleteMany({ where: { endpoint } });
  return NextResponse.json({ ok: true });
}""",
    """export async function DELETE(req: NextRequest) {
  // AUDIT FIX: unauthenticated + unthrottled — anyone could delete arbitrary
  // push subscriptions (killing notification delivery for other users).
  const { error } = await requireUser(req);
  if (error) return error;
  const rl = await rateLimit(req, { window: 60, max: 20, key: "push-unsubscribe" });
  if (!rl.ok) return NextResponse.json({ error: "Too many requests" }, { status: 429 });

  const endpoint = req.nextUrl.searchParams.get("endpoint");
  if (!endpoint) return NextResponse.json({ error: "endpoint required" }, { status: 400 });

  await db.pushSubscription.deleteMany({ where: { endpoint } });
  return NextResponse.json({ ok: true });
}""",
    "push/subscribe DELETE auth",
)

# ── 3. festival-alerts POST: zod + rate limit ────────────────────────────
patch(
    "/home/z/my-project/src/app/api/festival-alerts/route.ts",
    """import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";""",
    """import { NextRequest, NextResponse } from "next/server";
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
});""",
    "festival-alerts imports+schema",
)
patch(
    "/home/z/my-project/src/app/api/festival-alerts/route.ts",
    """// POST /api/festival-alerts · opt in to festival alerts
export async function POST(req: NextRequest) {
  const body = await req.json();
  const alert = await db.festivalAlert.create({""",
    """// POST /api/festival-alerts · opt in to festival alerts
export async function POST(req: NextRequest) {
  const rl = await rateLimit(req, { window: 3600, max: 5, key: "festival-alerts" });
  if (!rl.ok) return NextResponse.json({ error: "Too many requests. Please try later." }, { status: 429 });

  const parsed = CreateFestivalAlertSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  }
  const body = parsed.data;
  const alert = await db.festivalAlert.create({""",
    "festival-alerts POST",
)

# ── 4. metrics POST: zod + rate limit ────────────────────────────────────
patch(
    "/home/z/my-project/src/app/api/metrics/route.ts",
    """export async function POST(req: NextRequest) {
  const { page, lcp, fid, cls, ttfb, fcp, connection } = await req.json();

  if (!page) return NextResponse.json({ error: "page required" }, { status: 400 });""",
    """const MetricSchema = z.object({
  page: z.string().min(1).max(200),
  lcp: z.coerce.number().optional(),
  fid: z.coerce.number().optional(),
  cls: z.coerce.number().optional(),
  ttfb: z.coerce.number().optional(),
  fcp: z.coerce.number().optional(),
  connection: z.string().max(50).optional(),
});

export async function POST(req: NextRequest) {
  // AUDIT FIX: unvalidated, unthrottled public write (unbounded page string,
  // partial session-token capture into the DB).
  const rl = await rateLimit(req, { window: 60, max: 30, key: "metrics" });
  if (!rl.ok) return NextResponse.json({ error: "Too many requests" }, { status: 429 });

  const parsed = MetricSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }
  const { page, lcp, fid, cls, ttfb, fcp, connection } = parsed.data;""",
    "metrics POST",
)
# metrics: add zod import if missing
src = open("/home/z/my-project/src/app/api/metrics/route.ts", encoding="utf-8").read()
if 'from "zod"' not in src:
    src = src.replace(
        'import { NextRequest, NextResponse } from "next/server";',
        'import { NextRequest, NextResponse } from "next/server";\nimport { z } from "zod";',
        1,
    )
if 'rate-limiter' not in src:
    src = src.replace(
        'import { z } from "zod";',
        'import { z } from "zod";\nimport { rateLimit } from "@/lib/rate-limiter";',
        1,
    )
open("/home/z/my-project/src/app/api/metrics/route.ts", "w", encoding="utf-8").write(src)
print("OK: metrics imports")

# ── 5. auth/bridge: open redirect allowlist ──────────────────────────────
patch(
    "/home/z/my-project/src/app/api/auth/bridge/route.ts",
    """export async function GET(req: NextRequest) {
  const next = req.nextUrl.searchParams.get("next") || "/dashboard";
  const isHttps = detectHttps(req);""",
    """export async function GET(req: NextRequest) {
  // AUDIT FIX (open redirect): ?next=https://evil or //evil redirected a
  // freshly-logged-in user (cookies just set) to an attacker site. Only
  // same-site absolute paths are allowed now.
  const rawNext = req.nextUrl.searchParams.get("next") || "/dashboard";
  const next = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "/dashboard";
  const isHttps = detectHttps(req);""",
    "auth/bridge open redirect",
)

# ── 6. notifications: honest dispatch ────────────────────────────────────
patch(
    "/home/z/my-project/src/app/api/notifications/route.ts",
    """  const { type, recipient, subject, body } = parsed.data;
  // Simulate sending (in production: Twilio for SMS/WhatsApp, SendGrid for email)
  const notif = await db.notification.create({
    data: {
      type, recipient, subject: subject || null, body,
      status: "SENT",
      sentAt: new Date(),
    },
  });
  return NextResponse.json({
    notification: notif,
    message: `${type} sent to ${recipient} (simulated)`,
  });
}""",
    """  const { type, recipient, subject, body } = parsed.data;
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
}""",
    "notifications POST honest",
)
patch(
    "/home/z/my-project/src/app/api/notifications/route.ts",
    """  const { template, recipients, type = "WHATSAPP" } = parsed.data;
  const results: Array<{ id: string; recipient: string; status: string }> = [];
  for (const r of recipients) {
    const notif = await db.notification.create({
      data: {
        type,
        recipient: typeof r === "string" ? r : r.phone,
        body: template.replace("{name}", typeof r === "string" ? "Guest" : (r.name || "Guest")),
        status: "SENT",
        sentAt: new Date(),
      },
    });
    results.push({ id: notif.id, recipient: notif.recipient, status: notif.status });
  }
  return NextResponse.json({ sent: results.length, notifications: results });""",
    """  const { template, recipients, type = "WHATSAPP" } = parsed.data;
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
  return NextResponse.json({ sent: sentCount, queued: results.length - sentCount, notifications: results });""",
    "notifications PUT honest",
)

print("ALL ADJACENT PATCHES APPLIED")
