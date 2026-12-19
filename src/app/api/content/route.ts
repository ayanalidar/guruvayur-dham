import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff, getUserFromRequest } from "@/lib/auth";
import { withErrorHandler } from "@/lib/api-safe";
import { safeJsonBody } from "@/lib/api-safe";

// CRITICAL: opt out of Next.js's static route caching.
// In Next.js 15 App Router, GET route handlers can be statically cached
// at build time if they don't explicitly opt out. Without these flags,
// /api/content could be served as a frozen snapshot from build time —
// admin edits would never reach the public site until the next deploy.
// `dynamic = "force-dynamic"` + `revalidate = 0` together guarantee the
// handler runs on every request and the response is never cached.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const ContentUpdateSchema = z.object({
  key: z.string().min(1).max(200),
  value: z.string(),
  category: z.string().max(100).optional(),
  label: z.string().max(200).optional(),
});

const BulkContentUpdateSchema = z.object({
  updates: z.array(ContentUpdateSchema).min(1),
});

// GET /api/content · fetch all content blocks (or by ?category=)
// FUNCTIONAL (Round 3 F17 fix): wrapped in withErrorHandler.
// AUDIT FIX (R3 — data leak): the unauthenticated response included
// invoice.* blocks (bank account number, IFSC, GSTIN) seeded by /api/seed.
// Those are invoice-only values — they are filtered out of public
// responses and returned only to authenticated staff.
export const GET = withErrorHandler(async (req: NextRequest) => {
  const cat = req.nextUrl.searchParams.get("category");
  const session = await getUserFromRequest(req).catch(() => null);
  const isStaff = !!session && session.role !== "GUEST";
  const blocks = await db.contentBlock.findMany({
    where: cat ? { category: cat } : undefined,
  });
  const visible = isStaff ? blocks : blocks.filter((b) => !b.key.startsWith("invoice."));
  // convert to key->value map for easy frontend use
  const map: Record<string, string> = {};
  for (const b of visible) map[b.key] = b.value;
  return NextResponse.json(
    { blocks: visible, map },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
        // Surrogate-Control: tells Vercel's edge CDN NOT to cache this response.
        // Without this, the CDN may serve stale JSON to other users even though
        // we tell the browser "no-store".
        "Surrogate-Control": "no-store",
        // Pragma: no-cache - extra belt-and-suspenders for legacy HTTP/1.0 caches.
        "Pragma": "no-cache",
        // Tells the CDN+browser: this response expired at epoch 0 (always stale)
        "Expires": "0",
      },
    }
  );
});

// PATCH /api/content · update one or more content blocks
// body: { updates: [{ key, value }, ...] }
export async function PATCH(req: NextRequest) {
  const { session, error } = await requireStaff(req);
  if (error) return error;

  const parsed = BulkContentUpdateSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { updates } = parsed.data;
  const results: Array<{ id: string; key: string; value: string }> = [];
  for (const u of updates) {
    // SelfReliant-Phase2-4: snapshot the current value into ContentVersion
    // BEFORE overwriting, so admins can roll back via /api/content/versions.
    // Best-effort: if the snapshot write fails (e.g. transient DB blip) we
    // still proceed with the update - losing history is preferable to
    // blocking the editor.
    try {
      const existing = await db.contentBlock.findUnique({ where: { key: u.key } });
      if (existing) {
        const nextVersion =
          (await db.contentVersion.count({ where: { contentBlockKey: u.key } })) + 1;
        await db.contentVersion.create({
          data: {
            contentBlockKey: u.key,
            value: existing.value,
            version: nextVersion,
            updatedBy: session?.user?.id,
            userName: session?.user?.name,
          },
        });
      }
    } catch {}

    const r = await db.contentBlock.upsert({
      where: { key: u.key },
      create: { key: u.key, value: u.value, category: "general" },
      update: { value: u.value },
    });
    results.push({ id: r.id, key: r.key, value: r.value });
  }
  return NextResponse.json({ updated: results.length, results });
}
