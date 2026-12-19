import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireStaff, generateRef } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";

const KitchenItemSchema = z.object({
  itemId: z.string().min(1),
  name: z.string().min(1).max(200).optional(),
  qty: z.coerce.number().int().min(1).optional(),
  price: z.coerce.number().min(0).optional(),
});

const CreateKitchenOrderSchema = z.object({
  roomNumber: z.string().min(1).max(50),
  guestName: z.string().min(1).max(200),
  guestPhone: z.string().max(30).optional(),
  items: z.array(KitchenItemSchema).min(1),
  notes: z.string().optional(),
});

const KitchenOrderStatusEnum = z.enum(["NEW", "PREPARING", "READY", "DELIVERED", "CANCELLED"]);

const UpdateKitchenOrderSchema = z.object({
  id: z.string().min(1),
  status: KitchenOrderStatusEnum,
});

/** Safely parse the request body as JSON (a non-JSON body must 400, not 500). */
async function safeJsonBody(req: NextRequest): Promise<any | null> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

// GET /api/kitchen-orders · list all orders
export async function GET(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const status = req.nextUrl.searchParams.get("status");
  const where: any = {};
  if (status) where.status = status;
  const orders = await db.kitchenOrder.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return NextResponse.json({ orders });
}

// POST /api/kitchen-orders · create new order (from QR code in room - guests)
export async function POST(req: NextRequest) {
  // Rate limit guest orders to prevent spam (10 per minute per IP).
  const rl = await rateLimit(req, { window: 60, max: 10 });
  if (!rl.ok) return NextResponse.json({ error: "Too many orders. Please wait a minute." }, { status: 429 });

  const parsed = CreateKitchenOrderSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { roomNumber, guestName, guestPhone, items, notes } = parsed.data;

  // Calculate total from the SERVER-SIDE menu (client prices are ignored).
  // AUDIT FIX (R5): unknown itemIds were silently `continue`d — a crafted
  // or stale-menu order containing ONLY bogus ids was accepted as a
  // CONFIRMED ₹0 order, and unavailable items could be ordered. Unknown or
  // unavailable items now 400 with the offending ids, and an order with
  // zero valid items can never be created.
  let total = 0;
  const validatedItems: Array<{ itemId: string; name: string; qty: number; price: number }> = [];
  const invalidIds: string[] = [];
  for (const item of items) {
    const menuItem = await db.menuItem.findUnique({ where: { id: item.itemId } });
    if (!menuItem || menuItem.available === false) {
      invalidIds.push(item.itemId);
      continue;
    }
    const qty = item.qty || 1;
    total += menuItem.price * qty;
    validatedItems.push({ itemId: menuItem.id, name: menuItem.name, qty, price: menuItem.price });
  }
  if (invalidIds.length > 0) {
    return NextResponse.json(
      { error: `Some items are no longer available (please refresh the menu and re-order): ${invalidIds.join(", ")}` },
      { status: 400 }
    );
  }
  if (validatedItems.length === 0 || total <= 0) {
    return NextResponse.json({ error: "Order must contain at least one item" }, { status: 400 });
  }
  const ref = generateRef("KO");
  const order = await db.kitchenOrder.create({
    data: {
      reference: ref,
      roomNumber, guestName, guestPhone: guestPhone || null,
      items: JSON.stringify(validatedItems),
      total,
      notes: notes || null,
      status: "NEW",
    },
  });
  // Create notification to kitchen
  await db.notification.create({
    data: {
      type: "WHATSAPP",
      recipient: "kitchen@guruvayurdham.co.in",
      body: `NEW ORDER ${ref} from Room ${roomNumber} (${guestName}). Items: ${validatedItems.map((i) => `${i.name} x${i.qty}`).join(", ")}. Total: ₹${total}`,
      status: "QUEUED",
      relatedRef: ref,
    },
  });

  // ====== BROADCAST REAL-TIME EVENT ======
  fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event: "kitchen:order:new",
      data: { reference: ref, roomNumber, guestName, items, total, timestamp: new Date().toISOString() },
    }),
  }).catch(() => {});

  return NextResponse.json({ order, message: `Order placed · ${ref}. Kitchen notified.` });
}

// PATCH /api/kitchen-orders · update status (NEW → PREPARING → READY → DELIVERED)
// When status becomes PREPARING, mark as printed (sent to kitchen printer)
export async function PATCH(req: NextRequest) {
  const { error } = await requireStaff(req);
  if (error) return error;

  const parsed = UpdateKitchenOrderSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { id, status } = parsed.data;
  const data: any = { status };
  if (status === "PREPARING") data.printedAt = new Date();
  if (status === "DELIVERED") data.deliveredAt = new Date();
  // AUDIT FIX (R5): a missing/unknown id threw Prisma P2025 → raw 500.
  let order;
  try {
    order = await db.kitchenOrder.update({ where: { id }, data });
  } catch (e: any) {
    if (e?.code === "P2025") {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    throw e;
  }
  // Notify guest when ready
  if (status === "READY" && order.guestPhone) {
    await db.notification.create({
      data: {
        type: "WHATSAPP",
        recipient: order.guestPhone,
        body: `Your food order ${order.reference} is ready! It will be delivered to Room ${order.roomNumber} shortly.`,
        status: "QUEUED",
        relatedRef: order.reference,
      },
    });
  }
  return NextResponse.json({ order });
}
