import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { getSetting } from "@/lib/settings";
import { safeJsonBody } from "@/lib/api-safe";

const SchedulePostSchema = z.object({
  postId: z.string().min(1),
  scheduledAt: z.string().min(1),
});

const UpdatePostSeoSchema = z.object({
  postId: z.string().min(1),
  seoTitle: z.string().max(300).optional(),
  seoDescription: z.string().optional(),
  seoKeywords: z.string().optional(),
});

/**
 * GET /api/blog-schedule
 * Returns all scheduled posts (published + scheduled + draft)
 */
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const posts = await db.blogPost.findMany({
    orderBy: { scheduledAt: "asc" },
  });
  return NextResponse.json({
    posts: posts.map(p => ({
      ...p,
      content: JSON.parse(p.content),
      scheduled: p.scheduledAt && !p.published,
      dueForPublish: p.scheduledAt && !p.published && p.scheduledAt <= new Date(),
    })),
  });
}

/**
 * POST /api/blog-schedule
 * Schedule a post for auto-publish
 * body: { postId, scheduledAt }
 */
export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = SchedulePostSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { postId, scheduledAt } = parsed.data;

  const post = await db.blogPost.update({
    where: { id: postId },
    data: {
      scheduledAt: new Date(scheduledAt),
      published: false, // unpublish until scheduled time
    },
  });

  // Broadcast
  fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event: "blog:scheduled",
      data: { postId, title: post.title, scheduledAt },
    }),
  }).catch(() => {});

  return NextResponse.json({
    post,
    message: `Post scheduled for ${new Date(scheduledAt).toLocaleString("en-IN")}`,
  });
}

/**
 * PATCH /api/blog-schedule
 * Process scheduled posts · publishes any posts whose scheduledAt has passed.
 * Called by a cron job or manual trigger.
 *
 * SECURITY (Phase A H3 fix): CRON_SECRET-protected - prevents anyone from
 * mass-publishing drafts ahead of schedule or spamming realtime broadcasts.
 * Secret can be set in .env or via the admin Settings UI (encrypted Setting
 * table) - read at runtime via getSetting().
 */
export async function PATCH(req: NextRequest) {
  // CRON_SECRET check - fail-closed.
  const cronSecret = await getSetting("CRON_SECRET");
  if (!cronSecret) {
    return NextResponse.json(
      { error: "Server misconfiguration: CRON_SECRET not set. Blog scheduler disabled." },
      { status: 503 }
    );
  }
  const authHeader = req.headers.get("authorization") || "";
  const queryKey = req.nextUrl.searchParams.get("key") || "";
  if (authHeader !== `Bearer ${cronSecret}` && queryKey !== cronSecret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  const duePosts = await db.blogPost.findMany({
    where: {
      scheduledAt: { lte: now },
      published: false,
    },
  });

  let published = 0;
  for (const post of duePosts) {
    await db.blogPost.update({
      where: { id: post.id },
      data: { published: true },
    });
    published++;

    // Broadcast publish event
    fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "blog:published",
        data: { postId: post.id, title: post.title, slug: post.slug },
      }),
    }).catch(() => {});
  }

  return NextResponse.json({
    processed: duePosts.length,
    published,
    nextScheduled: await db.blogPost.findFirst({
      where: { scheduledAt: { gt: now }, published: false },
      orderBy: { scheduledAt: "asc" },
      select: { title: true, scheduledAt: true, slug: true },
    }),
  });
}

/**
 * PUT /api/blog-schedule
 * Update SEO metadata for a blog post
 * body: { postId, seoTitle, seoDescription, seoKeywords }
 */
export async function PUT(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = UpdatePostSeoSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { postId, seoTitle, seoDescription, seoKeywords } = parsed.data;

  const post = await db.blogPost.update({
    where: { id: postId },
    data: { seoTitle, seoDescription, seoKeywords },
  });

  return NextResponse.json({ post, message: "SEO metadata updated" });
}
