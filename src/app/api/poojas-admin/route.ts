import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff, getUserFromRequest } from "@/lib/auth";
import { safeJsonBody } from "@/lib/api-safe";

// CRITICAL: opt out of Next.js's static route caching.
// Without this, GET /api/poojas-admin could be frozen at build time
// and admin edits to poojas would never reach the live PoojaSection
// on the homepage.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const CreatePoojaSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().optional(),
  price: z.coerce.number().min(0).optional(),
  duration: z.string().max(100).optional(),
  category: z.string().max(100).optional(),
  sortOrder: z.coerce.number().int().min(0).optional(),
  active: z.boolean().optional(),
});

const UpdatePoojaSchema = z.object({
  id: z.string().min(1),
  // SECURITY (Phase2-MassAssignment): explicit whitelist of Pooja columns.
  // id/createdAt/updatedAt are server-controlled. Spec listed `category` (no
  // such column) and omitted prasadam/image/significance/sortOrder - adapted
  // to real Prisma field names so the admin UI's PATCH {name|price|duration|
  // prasadam|image|...} continues to work.
  data: z.object({
    name: z.string().max(200).optional(),
    description: z.string().max(2000).optional(),
    price: z.coerce.number().min(0).optional(),
    duration: z.string().max(100).optional(),
    prasadam: z.string().max(500).optional(),
    image: z.string().max(2000).optional(),
    significance: z.string().max(2000).optional(),
    sortOrder: z.coerce.number().int().min(0).optional(),
    active: z.boolean().optional(),
  }).strict(),
});

// GET /api/poojas-admin - list all poojas
// AUDIT FIX (R3): this GET is also used by the public /cms page, but it had
// NO `active` filter — inactive/draft poojas (and their internal pricing
// state) were exposed to anyone. Unauthenticated callers now only see
// active poojas; staff see the full list.
export async function GET(req: NextRequest) {
  const session = await getUserFromRequest(req).catch(() => null);
  const isStaff = !!session && session.role !== "GUEST";
  const poojas = await db.pooja.findMany({
    take: 1000,
    orderBy: { sortOrder: "asc" },
    ...(isStaff ? {} : { where: { active: true } }),
  });
  return NextResponse.json({ poojas });
}

// POST - create pooja
export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = CreatePoojaSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const pooja = await db.pooja.create({ data: parsed.data as any });
  return NextResponse.json({ pooja, message: "Pooja added" });
}

// PATCH - update pooja
export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = UpdatePoojaSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { id, data } = parsed.data;
  const pooja = await db.pooja.update({ where: { id }, data });
  return NextResponse.json({ pooja, message: "Pooja updated" });
}

// DELETE
// AUDIT FIX (R3): the admin UI sends { id } in the request BODY while this
// handler only read the query string — every delete 400'd (and the UI
// toasted "Deleted" anyway). Accept both, like /api/coupons does.
export async function DELETE(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  let id = req.nextUrl.searchParams.get("id");
  if (!id) {
    try {
      const body = await req.json();
      if (body && typeof body.id === "string") id = body.id;
    } catch {
      // no body — fall through to the 400 below
    }
  }
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  await db.pooja.delete({ where: { id } });
  return NextResponse.json({ deleted: true });
}
