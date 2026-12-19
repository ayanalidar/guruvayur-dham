import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limiter";
import { safeJsonBody } from "@/lib/api-safe";

/**
 * POST /api/reviews/submit
 * Rate limited: 3 reviews per hour per IP
 *
 * Phase4-Zod-Gaps: replaced manual `if (!authorName || ...)` checks with
 * Zod safeParse. All PII fields are now bounded (email/phone/name/text/title
 * capped, rating coerced to int 1-5). `stayDate` is kept permissive (max 50
 * chars) to preserve the existing DB write below.
 */
const SubmitReviewSchema = z.object({
  authorName: z.string().min(1).max(200),
  authorEmail: z.string().email().max(200).optional(),
  authorPhone: z.string().max(30).optional(),
  // AUDIT FIX: roomSlug was REQUIRED (min 1) while the UI labels it
  // "optional" — every default submission 400'd. Optional now.
  roomSlug: z.string().min(1).max(200).optional(),
  rating: z.coerce.number().int().min(1).max(5),
  text: z.string().min(1).max(2000),
  title: z.string().max(200).optional(),
  bookingRef: z.string().max(50).optional(),
  stayDate: z.string().max(50).optional(), // validated to parse below
});

export async function POST(req: NextRequest) {
  // Rate limit: 3 reviews per hour
  const rl = await rateLimit(req, { window: 3600, max: 3, key: "review:submit" });
  if (!rl.ok) {
    return NextResponse.json(
      { error: "You've submitted too many reviews recently. Please try again later." },
      { status: 429 }
    );
  }

  const parsed = SubmitReviewSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { authorName, authorEmail, authorPhone, rating, text, roomSlug, stayDate, bookingRef } = parsed.data;

  // Verified Stay badge: if the guest provided a bookingRef, look up the
  // Booking table. If a booking exists with this reference AND the guest's
  // phone matches, mark the review as verified. This is the basis for the
  // "Verified Stay" badge shown next to the review on the public site.
  // AUDIT FIX: the booking STATUS was fetched but never checked — a
  // CANCELLED or future (never-stayed) booking still earned the badge.
  // Only completed stays qualify now.
  let verifiedStay = false;
  if (bookingRef) {
    try {
      const booking = await db.booking.findUnique({
        where: { reference: bookingRef },
        select: { guestPhone: true, status: true },
      });
      if (
        booking &&
        (booking.status === "CHECKED_OUT" || booking.status === "CHECKED_IN") &&
        booking.guestPhone && authorPhone &&
        booking.guestPhone.replace(/[^0-9]/g, "") === authorPhone.replace(/[^0-9]/g, "")
      ) {
        verifiedStay = true;
      }
    } catch {
      // DB blip - leave verifiedStay=false (fail-open, review still accepted)
    }
  }

  // AUDIT FIX (500 on bad dates): an unparseable stayDate ("whenever") made
  // `new Date()` produce Invalid Date → Prisma threw a raw 500.
  const stayDateParsed = stayDate ? new Date(stayDate) : null;
  const stayDateSafe = stayDateParsed && !isNaN(stayDateParsed.getTime()) ? stayDateParsed : null;

  const review = await db.review.create({
    data: {
      authorName,
      authorAvatar: null,
      rating,
      text,
      reviewDate: new Date(),
      source: "GUEST_SUBMITTED",
      published: false, // pending moderation
      featured: false,
      moderated: false,
      guestEmail: authorEmail || null,
      guestPhone: authorPhone || null,
      roomSlug: roomSlug || null,
      stayDate: stayDateSafe,
      bookingRef: bookingRef || null,
      verifiedStay,
    },
  });

  // Notify admin via WebSocket
  fetch(`${process.env.REALTIME_URL || "http://localhost:3003"}/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event: "review:pending",
      data: { id: review.id, authorName, rating, text: text.slice(0, 100) },
    }),
  }).catch(() => {});

  // Log notification
  await db.notification.create({
    data: {
      type: "EMAIL",
      recipient: "manager@guruvayurdham.co.in",
      subject: `New review pending moderation · ${rating}★ from ${authorName}`,
      body: `A new guest review has been submitted and is pending your approval.\n\nAuthor: ${authorName}\nRating: ${rating}★\nText: ${text}\n\nReview in admin panel: /#/admin/hub → Reviews tab`,
      status: "QUEUED",
    },
  }).catch(() => {});

  return NextResponse.json({
    review,
    message: "Thank you for your review! It has been submitted for moderation and will appear on the website once approved by our team.",
  });
}
