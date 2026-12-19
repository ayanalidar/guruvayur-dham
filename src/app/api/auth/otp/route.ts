import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import crypto from "crypto";
import { rateLimit } from "@/lib/rate-limiter";
import { sendWhatsApp } from "@/lib/notify";

/**
 * POST /api/auth/otp
 * Sends an OTP to the given phone number.
 *
 * SECURITY:
 * - OTP generated with crypto.randomInt (NOT Math.random - that's predictable).
 * - OTP returned in response ONLY in dev/demo (NODE_ENV !== "production").
 *   In production, OTP is delivered via WhatsApp (when the WhatsApp Cloud API
 *   is configured) and NEVER returned in the response.
 * - Rate limited: 3 OTPs per 10 minutes per IP (prevents SMS bombing).
 *
 * AUDIT FIX (R5 — OTP login was dead in TWO ways):
 *   (a) The OTP was only ever written to a DB notification row — no guest
 *       could ever READ it in production, so OTP login could never succeed.
 *       It is now actually DELIVERED via WhatsApp (same Cloud API config the
 *       booking confirmations use) when configured.
 *   (b) Malformed JSON bodies crashed with 500 before validation — parse
 *       safely and 400.
 *
 * body: { phone }
 * returns: { sent: true, message, deliveredBy?: "whatsapp" } (+ otp in dev only)
 */
export async function POST(req: NextRequest) {
  // Rate limit - bombing protection.
  const rl = await rateLimit(req, { window: 600, max: 3, key: "auth:otp" });
  if (!rl.ok) {
    return NextResponse.json(
      { error: "Too many OTP requests. Please wait 10 minutes." },
      { status: 429 }
    );
  }

  let body: any = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { phone } = body || {};
  if (!phone || typeof phone !== "string") {
    return NextResponse.json({ error: "Phone required" }, { status: 400 });
  }

  // Cryptographically secure 6-digit OTP.
  const otp = crypto.randomInt(0, 1000000).toString().padStart(6, "0");

  const message = `Your Guruvayur Dham login OTP is ${otp}. Valid for 5 minutes. Do not share with anyone.`;

  // Delivery attempt via WhatsApp Cloud API (same credentials the booking
  // confirmations use — WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID in
  // the encrypted Setting table). Returns false when not configured.
  const deliveredByWhatsapp = await sendWhatsApp(phone, message).catch(() => false);

  // Store the OTP in the notification table (audit trail; also the record
  // /api/auth/login verifies against). /api/notifications is staff-only.
  await db.notification.create({
    data: {
      type: "SMS",
      recipient: phone,
      body: `Your Guruvayur Dham OTP is ${otp}. Valid for 5 minutes. Do not share with anyone.`,
      status: "SENT",
      sentAt: new Date(),
    },
  }).catch(() => {});

  const isDev = process.env.NODE_ENV !== "production";
  const res: any = {
    sent: true,
    deliveredBy: deliveredByWhatsapp ? "whatsapp" : "notification",
    message: deliveredByWhatsapp
      ? `OTP sent to ${phone} via WhatsApp`
      : isDev
        ? `OTP sent to ${phone}`
        : `OTP sent to ${phone}. If you don't receive it within a minute, please call us at +91-90908 20208.`,
  };
  // Only return the OTP in dev/demo - NEVER in production.
  if (isDev) {
    res.otp = otp;
    res.demo = true;
  }

  return NextResponse.json(res);
}
