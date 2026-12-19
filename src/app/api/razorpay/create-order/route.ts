import { NextRequest, NextResponse } from "next/server";
import { getSetting } from "@/lib/settings";
import { rateLimit } from "@/lib/rate-limiter";

/**
 * POST /api/razorpay/create-order
 * Creates a Razorpay order ID for the checkout.
 *
 * In production: makes a real API call to Razorpay's /v1/orders endpoint
 * using RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (read at runtime via
 * getSetting - admin can rotate keys from the Settings UI without a
 * redeploy; falls back to process.env for backwards compatibility).
 *
 * In demo mode (no keys): returns a simulated order ID so the checkout flow
 * can be tested end-to-end.
 *
 * body: { amount (in paise), receipt, notes? }
 * returns: { orderId, amount, currency, keyId, demo }
 */
export async function POST(req: NextRequest) {
  // Rate limit: 20 order creations per minute per IP (prevents order-spam
  // against the Razorpay API, which has strict rate limits of its own).
  const rl = await rateLimit(req, { window: 60, max: 20, key: "rzp-create-order" });
  if (!rl.ok) {
    return NextResponse.json({ error: "Too many requests. Please wait a moment." }, { status: 429 });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { amount, receipt, notes } = body || {};

  // Amount must be a positive integer in PAISE (no floats - paise fractions
  // are rejected by Razorpay and would surface as cryptic 400s later).
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 100) {
    return NextResponse.json({ error: "Amount must be at least ₹1 (100 paise), in whole paise" }, { status: 400 });
  }
  // Sanity cap: ₹10,00,000 per order (a room booking never exceeds this -
  // blocks using this endpoint to probe with absurd amounts).
  if (amount > 100000000) {
    return NextResponse.json({ error: "Amount exceeds the maximum allowed per order" }, { status: 400 });
  }

  const keyId = await getSetting("RAZORPAY_KEY_ID");
  const keySecret = await getSetting("RAZORPAY_KEY_SECRET");

  // ===== DEMO MODE (no API keys) =====
  // AUDIT FIX (fail-open): missing keys used to silently return a demo
  // order for REAL guests. Demo now requires an explicit opt-in flag.
  if (!keyId || !keySecret) {
    const demoAllowed =
      process.env.DEMO_PAYMENTS === "1" ||
      (await getSetting("DEMO_PAYMENTS")) === "1";
    if (!demoAllowed) {
      return NextResponse.json(
        { error: "Online payments are temporarily unavailable. Please contact us at +91-90908 20208." },
        { status: 503 },
      );
    }
    const demoOrderId = "order_demo_" + Math.random().toString(36).slice(2, 14);
    return NextResponse.json({
      orderId: demoOrderId,
      amount,
      currency: "INR",
      keyId: "rzp_test_DEMOKEY",
      demo: true,
      message: "Running in DEMO mode · no real payment will be charged.",
    });
  }

  // ===== PRODUCTION MODE =====
  try {
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const r = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        "Authorization": `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount, // in paise
        currency: "INR",
        receipt: receipt || `GD-${Date.now()}`,
        notes: notes || {},
        payment_capture: 1, // auto-capture
      }),
    });
    const order = await r.json();
    if (!r.ok) {
      return NextResponse.json({ error: order.error?.description || "Razorpay order creation failed" }, { status: 400 });
    }
    return NextResponse.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId,
      demo: false,
    });
  } catch (e: any) {
    return NextResponse.json({ error: "Request failed" }, { status: 500 });
  }
}
