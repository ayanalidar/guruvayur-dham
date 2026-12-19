import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { safeJsonBody } from "@/lib/api-safe";

// CRITICAL: opt out of Next.js static caching — see /api/poojas-admin for rationale.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const CreateEventSchema = z.object({
  name: z.string().min(1).max(200),
  date: z.string().min(1),
  dateISO: z.string().optional(),
  description: z.string().optional(),
  highlight: z.string().optional(),
  image: z.string().optional(),
  active: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).optional(),
});

const UpdateEventSchema = z.object({
  id: z.string().min(1),
  data: z.object({
    name: z.string().max(200).optional(),
    date: z.string().max(100).optional(),
    dateISO: z.string().optional(),
    description: z.string().max(2000).optional(),
    highlight: z.string().max(500).optional(),
    image: z.string().max(2000).optional(),
    active: z.boolean().optional(),
    sortOrder: z.coerce.number().int().min(0).optional(),
  }),
});

// AUDIT FIX (R3): GET built its auth check from a fabricated cookie-less
// request — it ALWAYS returned 401, so the Admin Events page could never
// load its list. Accept the real request and pass it to requireStaff.
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;
  const events = await db.event.findMany({ orderBy: { dateISO: "asc" } });
  return NextResponse.json({ events });
}

export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;
  const parsed = CreateEventSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  const data: any = { ...parsed.data };
  if (data.dateISO) data.dateISO = new Date(data.dateISO);
  const event = await db.event.create({ data });
  return NextResponse.json({ event });
}

export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;
  const parsed = UpdateEventSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const { id, data } = parsed.data;
  if (data.dateISO) data.dateISO = new Date(data.dateISO) as any;
  const event = await db.event.update({ where: { id }, data });
  return NextResponse.json({ event });
}

export async function DELETE(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;
  // AUDIT FIX (R5): malformed JSON body crashed with 500 before validation.
  let id: string | undefined;
  try { ({ id } = await req.json()); } catch { id = undefined; }
  // AUDIT FIX (R3): a missing/blank id made `db.event.delete({ where: { id: undefined } })`
  // throw a raw Prisma error (500). Validate first.
  if (!id || typeof id !== "string") {
    return NextResponse.json({ error: "id required" }, { status: 400 });
  }
  await db.event.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
