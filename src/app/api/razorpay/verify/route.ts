import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getSetting } from "@/lib/settings";
import { rateLimit } from "@/lib/rate-limiter";

/**
 * POST /api/razorpay/verify
 * Verifies the Razorpay payment signature after checkout.
 *
 * In production: verifies HMAC SHA256 signature using RAZORPAY_KEY_SECRET
 * (read at runtime via getSetting - so admin can rotate keys from the
 * Settings UI without a redeploy; falls back to process.env for backwards
 * compatibility).
 * In demo mode (no secret configured): accepts any payment as valid.
 *
 * SECURITY (Round 3 S3 fix): removed the `order_demo_*` bypass - was an
 * `||` short-circuit that let attackers bypass signature verification in
 * production by submitting `razorpay_order_id: "order_demo_anything"`.
 * Demo mode is now keyed solely on `!keySecret`.
 *
 * body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
 * returns: { verified: boolean, paymentId }
 */
export async function POST(req: NextRequest) {
  // Rate limit: 20 verifications per minute per IP.
  const rl = await rateLimit(req, { window: 60, max: 20, key: "rzp-verify" });
  if (!rl.ok) {
    return NextResponse.json({ error: "Too many requests. Please wait a moment." }, { status: 429 });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body || {};

  if (!razorpay_order_id || !razorpay_payment_id) {
    return NextResponse.json({ error: "Missing payment details" }, { status: 400 });
  }

  const keySecret = await getSetting("RAZORPAY_KEY_SECRET");

  // ===== DEMO MODE (explicit opt-in only) =====
  // AUDIT FIX (fail-open): an unset/unreadable secret used to accept ANY
  // payment as verified — a settings regression made every booking free.
  // Demo now requires DEMO_PAYMENTS=1 (env or Setting); otherwise fail closed.
  if (!keySecret) {
    const demoAllowed =
      process.env.DEMO_PAYMENTS === "1" ||
      (await getSetting("DEMO_PAYMENTS")) === "1";
    if (!demoAllowed) {
      return NextResponse.json(
        { verified: false, error: "Payment gateway not configured - payment could not be verified." },
        { status: 503 },
      );
    }
    return NextResponse.json({
      verified: true,
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      demo: true,
      message: "Payment verified in DEMO mode. No real charge was made.",
    });
  }

  // ===== PRODUCTION MODE (signature verification required) =====
  try {
    const expectedSignature = crypto
      .createHmac("sha256", keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    // Constant-time comparison to prevent timing attacks.
    const sigBuf = Buffer.from(String(razorpay_signature || ""));
    const expBuf = Buffer.from(expectedSignature);
    const verified =
      sigBuf.length === expBuf.length &&
      crypto.timingSafeEqual(sigBuf, expBuf);

    if (!verified) {
      return NextResponse.json({ verified: false, error: "Signature mismatch · possible tampering" }, { status: 400 });
    }
    return NextResponse.json({
      verified: true,
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      demo: false,
    });
  } catch (e: any) {
    return NextResponse.json({ verified: false, error: "Payment verification failed" }, { status: 500 });
  }
}
