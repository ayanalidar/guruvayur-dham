import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { withRetry } from "@/lib/retry";

/**
 * POST /api/reviews/checkout-funnel
 *
 * Post-stay review funnel - finds all bookings that checked out ~2 hours ago
 * and haven't been sent a review request yet. Creates a ReviewRequest row
 * and sends a WhatsApp message with a direct Google Reviews link.
 *
 * This endpoint is designed to be called by a cron job every 15 minutes.
 * On Vercel, use Vercel Cron (vercel.json). On Hostinger, use a system
 * crontab (every 15 min) hitting this URL via curl.
 *
 * Flow:
 *   1. Booking checks out at 11:00 AM
 *   2. At 1:00 PM (2hrs later), this endpoint finds the booking
 *   3. Creates a ReviewRequest row (status: PENDING)
 *   4. Sends WhatsApp message with Google Reviews link
 *   5. Marks ReviewRequest as SENT
 *   6. Guest clicks link → leaves review → Google notifies us
 *   7. Admin can mark as COMPLETED in the dashboard
 *
 * The Google Reviews link is editable via CMS content block
 * "reviews.googleLink" (default: https://g.page/r/GURUVAYUR_DHAM/review).
 *
 * Query params:
 *   - ?dryRun=1  - returns what would be sent without actually sending
 *   - ?hours=2   - override the hours-after-checkout window (default: 2)
 */

/**
 * GET /api/reviews/checkout-funnel
 * Same as POST — for external cron services (cron-job.org) that send GET.
 * Also accepts ?key=CRON_SECRET for auth (cron-job.org doesn't send headers).
 */
export async function GET(req: NextRequest) {
  // Add ?key= to authorization header for the POST handler
  const queryKey = req.nextUrl.searchParams.get("key") || "";
  if (queryKey && !req.headers.get("authorization")) {
    req.headers.set("authorization", `Bearer ${queryKey}`);
  }
  return POST(req);
}

export async function POST(req: NextRequest) {
  // CRON_SECRET check - fail-closed (if secret is unset, refuse all requests).
  // This prevents unauthorized triggering of WhatsApp review messages.
  // Vercel Cron sets CRON_SECRET automatically; on VPS, set it in .env or
  // via the admin Settings UI (encrypted Setting table).
  const cronSecret = await getSetting("CRON_SECRET");
  if (!cronSecret) {
    return NextResponse.json(
      { error: "Server misconfiguration: CRON_SECRET not set. Review funnel disabled." },
      { status: 503 }
    );
  }
  const authHeader = req.headers.get("authorization") || "";
  const queryKey = req.nextUrl.searchParams.get("key") || "";
  if (authHeader !== `Bearer ${cronSecret}` && queryKey !== cronSecret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const dryRun = req.nextUrl.searchParams.get("dryRun") === "1";

  // AUDIT FIX (funnel could never fire):
  //  (a) checkOut is stored as a UTC MIDNIGHT (date-only) by every booking
  //      path, but the old filter looked for checkouts inside a 15-minute
  //      mid-day slice — a UTC midnight NEVER falls in it → 0 matches, 0
  //      review requests, forever.
  //  (b) "COMPLETED" is not a valid status (the schema uses CHECKED_OUT).
  // The window is now "checkOut falls on TODAY's UTC date" (the cron runs
  // 13:00 IST — 2h after the 11:00 IST checkout, as originally designed).
  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setUTCHours(0, 0, 0, 0);
  const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);

  const eligibleBookings = await db.booking.findMany({
    where: {
      checkOut: {
        gte: todayStart,
        lt: tomorrowStart,
      },
      status: { in: ["CONFIRMED", "CHECKED_IN", "CHECKED_OUT"] },
    },
  });

  // Filter out bookings that already have a ReviewRequest
  const results: Array<{ bookingRef: string; guestName: string; status: string }> = [];
  let sentCount = 0;
  let skippedCount = 0;

  for (const booking of eligibleBookings) {
    // Skip bookings without a valid phone number
    if (!booking.guestPhone || booking.guestPhone.trim().length < 10) {
      skippedCount++;
      results.push({
        bookingRef: booking.reference,
        guestName: booking.guestName,
        status: "skipped_no_phone",
      });
      continue;
    }
    // Check if we already sent a review request for this booking
    const existing = await db.reviewRequest.findFirst({
      where: { bookingRef: booking.reference },
    });

    if (existing) {
      skippedCount++;
      results.push({
        bookingRef: booking.reference,
        guestName: booking.guestName,
        status: "already_sent",
      });
      continue;
    }

    // Get the Google Reviews link from CMS content blocks (with fallback)
    let reviewLink = "https://g.page/r/GURUVAYUR_DHAM/review";
    try {
      const contentBlock = await db.contentBlock.findUnique({
        where: { key: "reviews.googleLink" },
      });
      if (contentBlock?.value) reviewLink = contentBlock.value;
    } catch {}

    if (dryRun) {
      results.push({
        bookingRef: booking.reference,
        guestName: booking.guestName,
        status: "would_send",
      });
      continue;
    }

    // Create the ReviewRequest record
    const reviewRequest = await db.reviewRequest.create({
      data: {
        bookingRef: booking.reference,
        guestName: booking.guestName,
        guestPhone: booking.guestPhone,
        guestEmail: booking.guestEmail || null,
        reviewLink,
        status: "PENDING",
      },
    });

    // Build the WhatsApp message
    const message = `Namaskaram ${booking.guestName}! 🙏

Thank you for choosing Guruvayur Dham for your stay. We hope you had a blessed visit! 🛕

Your feedback means the world to us. Would you take 60 seconds to share your experience on Google?

👉 ${reviewLink}

It helps other pilgrims find us and helps us serve you better next time.

With gratitude,
Guruvayur Dham Team 🙏`;

    // Try to send via WhatsApp Business API (if configured)
    const whatsappSent = await sendWhatsAppMessage(booking.guestPhone, message);

    // Log the notification
    await db.notification.create({
      data: {
        type: "WHATSAPP",
        recipient: booking.guestPhone,
        body: message,
        status: whatsappSent ? "SENT" : "QUEUED",
        sentAt: whatsappSent ? new Date() : null,
        relatedRef: booking.reference,
      },
    });

    // Update the ReviewRequest status
    await db.reviewRequest.update({
      where: { id: reviewRequest.id },
      data: {
        status: whatsappSent ? "SENT" : "PENDING",
        sentAt: whatsappSent ? new Date() : null,
      },
    });

    sentCount++;
    results.push({
      bookingRef: booking.reference,
      guestName: booking.guestName,
      status: whatsappSent ? "sent" : "queued",
    });
  }

  return NextResponse.json({
    window: {
      start: todayStart.toISOString(),
      end: tomorrowStart.toISOString(),
    },
    totalEligible: eligibleBookings.length,
    sent: sentCount,
    skipped: skippedCount,
    dryRun,
    results,
  });
}

/**
 * Send a WhatsApp message via Meta's WhatsApp Business API.
 * Returns true if sent, false if not configured (dev mode) or failed.
 * Configuration is read via getSetting() (encrypted Setting table +
 * process.env fallback).
 */
async function sendWhatsAppMessage(to: string, message: string): Promise<boolean> {
  const token = await getSetting("WHATSAPP_ACCESS_TOKEN");
  const phoneNumberId = await getSetting("WHATSAPP_PHONE_NUMBER_ID");

  if (!token || !phoneNumberId) {
    // Only log in dev - PII in prod logs is risky.
    if (process.env.NODE_ENV !== "production") {
      console.log("[DEV] WhatsApp message not sent (env vars not set):", message.slice(0, 80));
    }
    return false; // queued, not sent
  }

  // Format phone number (remove spaces, dashes, +; ensure country code)
  const formattedPhone = to.replace(/[^0-9]/g, "");

  try {
    // SelfReliant-Phase2-4: wrap Meta Graph API fetch in withRetry so a
    // transient 5xx from Facebook doesn't silently drop the review-request
    // WhatsApp message. Circuit breaker key "whatsapp" is shared with
    // /api/whatsapp/webhook so admin sees one consolidated failure state
    // for the WhatsApp integration on the Health Dashboard.
    const res = await withRetry(
      () => fetch(`https://graph.facebook.com/v18.0/${phoneNumberId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: formattedPhone,
          type: "text",
          text: { body: message },
        }),
      }),
      { maxRetries: 2, circuitBreakerKey: "whatsapp" },
    );
    return res.ok;
  } catch (error) {
    console.error("Failed to send WhatsApp message:", error);
    return false;
  }
}
