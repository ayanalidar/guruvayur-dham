import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireStaff, getUserFromRequest } from "@/lib/auth";
import { buildInvoiceData } from "@/lib/invoice";

/**
 * GET /api/invoice?bookingId=xxx
 * Get invoice data for a booking.
 *
 * SECURITY (Phase A C3 fix - IDOR):
 * - Staff can view any booking's invoice.
 * - Guests can view only invoices for bookings whose guestPhone matches their
 *   own user.phone. This prevents IDOR - without this check, anyone passing
 *   any bookingId could retrieve the guest's name, phone, email, and amount.
 *
 * AUDIT FIX (GST mismatch): this route used to hardcode CGST 6% + SGST 6%,
 * a FAKE GSTIN (32ABCDE1234F1Z5 — a Kerala code, this property is in UP) and
 * its own "INV-{reference}" numbering — the same booking produced DIFFERENT
 * totals here vs the PDF path. It now delegates to buildInvoiceData, the
 * single source of truth (settings-driven GST rates + real GSTIN + the
 * sequential DB invoice number).
 */
export async function GET(req: NextRequest) {
  const bookingId = req.nextUrl.searchParams.get("bookingId");
  if (!bookingId) return NextResponse.json({ error: "bookingId required" }, { status: 400 });

  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    include: { room: true },
  });
  if (!booking) return NextResponse.json({ error: "Booking not found" }, { status: 404 });

  // Authorization - staff OR booking owner.
  const session = await getUserFromRequest(req);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const isStaff = session.role !== "GUEST";
  if (!isStaff) {
    // Guest - must own this booking (match by phone or email).
    const guestPhone = session.user.phone || "";
    const guestEmail = session.user.email || "";
    const owns = booking.guestPhone === guestPhone
      || (booking.guestEmail && booking.guestEmail === guestEmail);
    if (!owns) {
      return NextResponse.json({ error: "Forbidden - not your booking" }, { status: 403 });
    }
  }

  // Build invoice data via the shared single source of truth.
  const data = await buildInvoiceData(bookingId);
  if (!data) return NextResponse.json({ error: "Booking not found" }, { status: 404 });

  const invoice = {
    invoiceNumber: data.invoiceNumber,
    invoiceDate: data.invoiceDate,
    dueDate: data.dueDate,
    // From
    fromName: data.fromName,
    fromAddress: data.fromAddress,
    fromPhone: data.fromPhones,
    fromEmail: data.fromEmail,
    fromGST: data.fromGSTIN,
    // To
    toName: data.toName,
    toAddress: data.toAddress,
    toPhone: data.toPhone,
    toEmail: data.toEmail,
    toGST: data.toGSTIN,
    // Items
    // AUDIT FIX (R4): rate floored to paise — Math.round made N × rate
    // disagree with the amount line (see invoice.ts for the full rationale).
    items: [
      {
        description: `${booking.room.name} · ${booking.nights} night(s)`,
        hsn: "996331",
        qty: booking.nights,
        rate: booking.nights > 0
          ? Math.floor((booking.amount / booking.nights) * 100) / 100
          : booking.amount,
        amount: booking.amount,
      },
    ],
    subtotal: booking.amount,
    cgstRate: data.cgstRate,
    sgstRate: data.sgstRate,
    cgst: data.cgstAmount,
    sgst: data.sgstAmount,
    total: data.grandTotal,
    notes: "Thank you for choosing Guruvayur Dham. All amounts in INR.",
    terms: "Payment due on check-out. Cancellation as per booking policy.",
    ...(data.bookingStatus === "CANCELLED" ? { cancelled: true } : {}),
  };

  return NextResponse.json({ invoice, booking });
}

/**
 * PATCH /api/invoice · save edited invoice (staff only - admin invoice generator).
 *
 * AUDIT FIX (R3 — fake save): this handler used to just ECHO the body with
 * `saved: true` — nothing was persisted, yet the UI toasted "Invoice
 * saved · ready for PDF/print" and every edit was silently lost. The
 * GLOBAL invoice fields the editor changes (hotel name, GSTIN, terms, …)
 * are now persisted to the invoice.* ContentBlocks that buildInvoiceData()
 * reads — so they take effect on every invoice PDF from now on.
 * Per-booking fields (guest name, items, totals) are derived from booking
 * data and are returned unchanged for preview; the response says so.
 */
export async function PATCH(req: NextRequest) {
  const { session, error } = await requireStaff(req);
  if (error) return error;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // Persist global invoice settings from the editor's From-side fields.
  const globalMappings: Array<{ field: string; key: string; label: string }> = [
    { field: "fromName", key: "invoice.hotelName", label: "Invoice · Hotel Name" },
    { field: "fromGST", key: "invoice.gstin", label: "Invoice · Hotel GSTIN" },
    { field: "fromAddress", key: "invoice.address", label: "Invoice · Hotel Address" },
    { field: "fromPhone", key: "invoice.phones", label: "Invoice · Hotel Phones" },
    { field: "fromEmail", key: "invoice.email", label: "Invoice · Hotel Email" },
    { field: "terms", key: "invoice.terms", label: "Invoice · Terms & Conditions" },
  ];
  const savedKeys: string[] = [];
  for (const m of globalMappings) {
    const value = body?.[m.field];
    if (typeof value === "string" && value.trim().length > 0) {
      await db.contentBlock.upsert({
        where: { key: m.key },
        create: { key: m.key, value, category: "invoice", label: m.label },
        update: { value },
      });
      savedKeys.push(m.key);
    }
  }

  return NextResponse.json({
    invoice: body,
    saved: true,
    persistedGlobalFields: savedKeys,
    note:
      "Global invoice details (hotel name, GSTIN, address, phones, email, terms) are saved and apply to all invoices. " +
      "Guest and item fields are generated from the booking record — edit the booking itself to change them.",
    updatedBy: session?.user?.name || "staff",
  });
}
