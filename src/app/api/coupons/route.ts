import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { validateCoupon } from "@/lib/pricing";
import { requireStaff } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";
import { safeJsonBody } from "@/lib/api-safe";

const CouponTypeEnum = z.enum(["PERCENTAGE", "FLAT"]);

// AUDIT FIXES (2026-12) — the create/update schemas had type-blind bounds:
//  • CREATE accepted a PERCENTAGE value ≥ 100 → a "1000" typo = 1000% off
//    → ₹0-advance CONFIRMED bookings for a ₹1 payment.
//  • UPDATE capped value at 100 for ALL types → a ₹500 FLAT coupon could be
//    created but never edited.
//  • minBooking / usageLimit were optional in the schema but required by the
//    Prisma model → creating without them crashed with a raw 500.
//  • validFrom/validTo accepted any string ("tomorrow" → 500) and inverted
//    ranges were allowed.
const CreateCouponSchema = z.object({
  code: z.string().min(1).max(50),
  description: z.string().max(500).optional(),
  type: CouponTypeEnum,
  value: z.coerce.number().min(0),
  maxDiscount: z.coerce.number().min(0).optional(),
  minBooking: z.coerce.number().min(0).default(0),
  usageLimit: z.coerce.number().int().min(0).default(0),
  validFrom: z.coerce.date(),
  validTo: z.coerce.date(),
  active: z.boolean().optional(),
}).refine((d) => d.validTo > d.validFrom, {
  message: "validTo must be after validFrom",
});

const UpdateCouponSchema = z.object({
  id: z.string().min(1),
  // SECURITY (Phase2-MassAssignment): explicit whitelist - `code` is immutable
  // after creation (it's the user-facing identifier) and `usedCount` is
  // server-controlled (incremented by markCouponUsed on each redemption).
  data: z.object({
    description: z.string().max(500).optional(),
    type: CouponTypeEnum.optional(),
    value: z.coerce.number().min(0).optional(),
    maxDiscount: z.coerce.number().min(0).nullable().optional(),
    minBooking: z.coerce.number().min(0).optional(),
    usageLimit: z.coerce.number().int().min(0).optional(),
    validFrom: z.coerce.date().optional(),
    validTo: z.coerce.date().optional(),
    active: z.boolean().optional(),
  }).strict(),
}).refine(
  (d) =>
    !(d.data.validFrom && d.data.validTo) || d.data.validTo > d.data.validFrom,
  { message: "validTo must be after validFrom" },
);

const ValidateCouponSchema = z.object({
  code: z.string().min(1).max(50),
  bookingAmount: z.coerce.number().min(0),
});

// Bound a coupon value by its type (after parsing, so the type is known).
function boundValueByType(type: string | undefined, value: number): string | null {
  if (type === "PERCENTAGE" && value > 100) {
    return "A PERCENTAGE coupon cannot exceed 100%";
  }
  if (type === "FLAT" && value > 1000000) {
    return "A FLAT coupon cannot exceed ₹10,00,000";
  }
  return null;
}

// GET /api/coupons · list all coupons
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const coupons = await db.coupon.findMany({ take: 1000, orderBy: { code: "asc" } });
  return NextResponse.json({ coupons });
}

// POST /api/coupons · create new coupon
export async function POST(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = CreateCouponSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const valueError = boundValueByType(parsed.data.type, parsed.data.value);
  if (valueError) {
    return NextResponse.json({ error: valueError }, { status: 400 });
  }
  // AUDIT FIX (R5): creating a duplicate code threw Prisma P2002 → raw 500
  // (with an "Invalid input" toast lying about success in AdminCoupons).
  let coupon;
  try {
    coupon = await db.coupon.create({ data: parsed.data as any });
  } catch (e: any) {
    if (e?.code === "P2002") {
      return NextResponse.json(
        { error: `Coupon code "${parsed.data.code}" already exists` },
        { status: 409 }
      );
    }
    throw e;
  }
  return NextResponse.json({ coupon });
}

// PATCH /api/coupons · update coupon
export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = UpdateCouponSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { id, data } = parsed.data;

  // Type-aware bound: use the NEW type if provided, else the stored type.
  let effectiveType: "PERCENTAGE" | "FLAT" | undefined = data.type;
  if (effectiveType === undefined) {
    const existing = await db.coupon.findUnique({
      where: { id },
      select: { type: true },
    });
    effectiveType = existing?.type as "PERCENTAGE" | "FLAT" | undefined;
  }
  if (data.value !== undefined) {
    const valueError = boundValueByType(effectiveType, data.value);
    if (valueError) return NextResponse.json({ error: valueError }, { status: 400 });
  }

  const coupon = await db.coupon.update({ where: { id }, data });
  return NextResponse.json({ coupon });
}

// DELETE /api/coupons?id=xxx  (also accepts { id } in the JSON body —
// AUDIT FIX: AdminCoupons sends the id in the body, the route only read the
// query param, so every delete from that screen 400'd while the UI toasted
// "Deleted".)
export async function DELETE(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  let id = req.nextUrl.searchParams.get("id");
  if (!id) {
    const body = await req.json().catch(() => ({} as any));
    id = body?.id || null;
  }
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  await db.coupon.delete({ where: { id } });
  return NextResponse.json({ deleted: true });
}

// PUT /api/coupons/validate · validate a coupon code against a booking amount
export async function PUT(req: NextRequest) {
  // AUDIT FIX: unthrottled public endpoint = unlimited coupon-code
  // enumeration oracle (reveals valid codes + their discount terms).
  const rl = await rateLimit(req, { window: 60, max: 20, key: "coupon-validate" });
  if (!rl.ok) {
    return NextResponse.json(
      { valid: false, message: "Too many attempts. Please wait a moment.", discount: 0 },
      { status: 429 },
    );
  }

  const parsed = ValidateCouponSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { valid: false, message: "Invalid input", discount: 0, error: "Invalid input" },
      { status: 400 }
    );
  }
  const { code, bookingAmount } = parsed.data;
  const result = await validateCoupon(code, bookingAmount);
  return NextResponse.json(result);
}
