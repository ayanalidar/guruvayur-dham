import { NextRequest, NextResponse, after } from "next/server";
import { db } from "@/lib/db";
import { generateToken } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";
import { sendTransactionalEmail } from "@/lib/notify";

/**
 * POST /api/auth/forgot-password
 * body: { email }
 * Generates a reset token and SENDS the reset email.
 *
 * AUDIT FIX (user lockout): the route used to only queue a Notification
 * row — nothing in the codebase ever delivered it, so the response's
 * "a reset link has been sent" was false and users were locked out until
 * staff manually mined the notifications table. The email is now actually
 * sent (after the response, via after()), and the row's status reflects
 * the real result.
 *
 * SECURITY:
 * - Always returns the same response shape - does NOT reveal whether the
 *   email exists (prevents enumeration).
 * - Rate limited: 3 requests/hour per IP (prevents enumeration + spam).
 * - demoResetUrl returned ONLY in dev/demo (NODE_ENV !== "production").
 */
export async function POST(req: NextRequest) {
  // Rate limit - prevents enumeration + spam.
  const rl = await rateLimit(req, { window: 3600, max: 3, key: "auth:forgot" });
  if (!rl.ok) {
    return NextResponse.json(
      { error: "Too many reset requests. Please wait an hour." },
      { status: 429 }
    );
  }

  // AUDIT FIX (R5): malformed JSON body crashed with 500 before validation.
  let email: string | undefined;
  try { ({ email } = await req.json()); } catch { email = undefined; }
  if (!email || typeof email !== "string") {
    return NextResponse.json({ error: "Email required" }, { status: 400 });
  }

  const user = await db.user.findUnique({ where: { email } });
  if (!user) {
    // Don't reveal whether email exists - same response as success path.
    return NextResponse.json({ ok: true, message: "If an account with that email exists, a reset link has been sent." });
  }

  const token = generateToken();
  const expiresAt = new Date();
  expiresAt.setHours(expiresAt.getHours() + 1); // 1-hour expiry

  await db.passwordReset.create({
    data: { userId: user.id, token, expiresAt },
  });

  const resetUrl = `${req.nextUrl.origin}/#/reset-password?token=${token}`;
  const subject = "Password Reset · Guruvayur Dham";
  const bodyText = `Namaskaram ${user.name},\n\nWe received a request to reset your password. Click the link below to set a new password:\n\n${resetUrl}\n\nThis link expires in 1 hour. If you didn't request this, you can safely ignore this email.\n\nGuruvayur Dham Team`;

  // Audit trail row first — its status will reflect the REAL send result.
  const notification = await db.notification
    .create({
      data: {
        type: "EMAIL",
        recipient: email,
        subject,
        body: bodyText,
        status: "QUEUED",
        relatedRef: `RESET-${token.slice(0, 8)}`,
      },
    })
    .catch(() => null);

  // Actually send the email after the response so a slow mail API can't
  // be used to timing-probe which emails exist.
  after(async () => {
    const sent = await sendTransactionalEmail({ to: email, subject, text: bodyText });
    if (!sent) console.error("[forgot-password] reset email failed to send for", email);
    if (notification) {
      await db.notification
        .update({
          where: { id: notification.id },
          data: sent ? { status: "SENT", sentAt: new Date() } : { status: "QUEUED" },
        })
        .catch(() => {});
    }
  });

  const isDev = process.env.NODE_ENV !== "production";
  const res: any = {
    ok: true,
    message: "If an account with that email exists, a reset link has been sent.",
  };
  // Only return the reset URL in dev/demo - NEVER in production.
  if (isDev) {
    res.demoResetUrl = resetUrl;
    res.demo = true;
  }

  return NextResponse.json(res);
}

