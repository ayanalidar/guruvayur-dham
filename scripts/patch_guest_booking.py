#!/usr/bin/env python3
"""Patch guest-booking route: Path1/Path2 return booleans (dash-safe replacement)."""
import re

P = "/home/z/my-project/src/app/api/guest-booking/route.ts"
src = open(P, encoding="utf-8").read()

# ── Patch 1: Path 1 Hostinger block ──────────────────────────────────
old1 = """  if (await isHostingerMailConfigured()) {
    // Send to guest (if email provided) with BCC to hotel
    if (recipients.length > 0) {
      try {
        const result = await sendEmailViaHostinger({
          to: recipients,
          bcc: bccRecipients,
          subject,
          text: body + (downloadLink ? `\\n\\nDownload invoice: ${downloadLink}` : ""),
          html: htmlBody,
          ...(pdfAttachment ? { attachments: [pdfAttachment] } : {}),
        } as any);
        if (result.ok) return;
      } catch (e: any) {
        console.error("Hostinger Mail send to guest failed:", e?.message);
      }
    }

    // Always send a separate copy to hotel (in case BCC was filtered)
    try {
      await sendEmailViaHostinger({
        to: HOTEL_EMAILS,
        subject: to ? `[BOOKING COPY] ${subject}` : subject,
        text: body + (downloadLink ? `\\n\\nDownload invoice: ${downloadLink}` : ""),
        html: htmlBody,
        ...(pdfAttachment ? { attachments: [pdfAttachment] } : {}),
      } as any);
    } catch (e: any) {
      console.error("Hostinger Mail send to hotel failed:", e?.message);
    }
    return;
  }"""

new1 = """  if (await isHostingerMailConfigured()) {
    let guestSent = false;
    // Send to guest (if email provided) with BCC to hotel
    if (recipients.length > 0) {
      try {
        const result = await sendEmailViaHostinger({
          to: recipients,
          bcc: bccRecipients,
          subject,
          text: body + (downloadLink ? `\\n\\nDownload invoice: ${downloadLink}` : ""),
          html: htmlBody,
          ...(pdfAttachment ? { attachments: [pdfAttachment] } : {}),
        } as any);
        guestSent = result.ok;
        if (!result.ok) console.error("Hostinger Mail send to guest failed:", result.message);
      } catch (e: any) {
        console.error("Hostinger Mail send to guest failed:", e?.message);
      }
    }

    // Always send a separate copy to hotel (in case BCC was filtered)
    let hotelSent = false;
    try {
      const hotelResult = await sendEmailViaHostinger({
        to: HOTEL_EMAILS,
        subject: to ? `[BOOKING COPY] ${subject}` : subject,
        text: body + (downloadLink ? `\\n\\nDownload invoice: ${downloadLink}` : ""),
        html: htmlBody,
        ...(pdfAttachment ? { attachments: [pdfAttachment] } : {}),
      } as any);
      hotelSent = hotelResult.ok;
      if (!hotelResult.ok) console.error("Hostinger Mail send to hotel failed:", hotelResult.message);
    } catch (e: any) {
      console.error("Hostinger Mail send to hotel failed:", e?.message);
    }
    // Success = the guest received it; when the guest has no email the
    // hotel copy is the only deliverable.
    return recipients.length > 0 ? guestSent : hotelSent;
  }"""

assert old1 in src, "Path1 block not found"
src = src.replace(old1, new1, 1)

# ── Patch 2: SMTP fallback returns booleans ──────────────────────────
old2 = """  if (!smtpHost || !smtpUser || !smtpPass) return; // neither method configured - skip silently

  try {
    const nodemailer = await import("nodemailer" as string).catch(() => null) as any;
    if (!nodemailer) return;"""
new2 = """  if (!smtpHost || !smtpUser || !smtpPass) return false; // neither method configured - caller keeps the notification QUEUED

  try {
    const nodemailer = await import("nodemailer" as string).catch(() => null) as any;
    if (!nodemailer) return false;"""
assert old2 in src, "SMTP head not found"
src = src.replace(old2, new2, 1)

old3 = """      { maxRetries: 2, circuitBreakerKey: "smtp" },
    );
  } catch {
    // swallow - booking still confirmed
  }
}

/** HTML-escape helper - kept local to avoid changing the import surface. */"""
new3 = """      { maxRetries: 2, circuitBreakerKey: "smtp" },
    );
    return true;
  } catch {
    return false; // caller keeps the notification QUEUED for the cron retry
  }
}

/** HTML-escape helper - kept local to avoid changing the import surface. */"""
assert old3 in src, "SMTP tail not found"
src = src.replace(old3, new3, 1)

open(P, "w", encoding="utf-8").write(src)
print("guest-booking email patches applied OK")
