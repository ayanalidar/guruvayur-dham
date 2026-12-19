/**
 * Generate an invoice PDF for a booking against the TEST database and
 * verify the advance/balance fields are present.
 * Usage: DATABASE_URL=... npx tsx scripts/test-invoice-advance.ts <bookingId>
 */
import { buildInvoiceData } from "../src/lib/invoice";
import { generateInvoicePdf } from "../src/lib/invoice-pdf";
import * as fs from "fs";

(async () => {
  const bookingId = process.argv[2];
  if (!bookingId) {
    console.error("usage: tsx scripts/test-invoice-advance.ts <bookingId>");
    process.exit(1);
  }
  const data = await buildInvoiceData(bookingId);
  if (!data) {
    console.error("no invoice data - booking not found?");
    process.exit(1);
  }
  console.log("invoiceNumber:", data.invoiceNumber);
  console.log("grandTotal:", data.grandTotal);
  console.log("paidAmount:", data.paidAmount);
  console.log("advanceReceived:", data.advanceReceived);
  console.log("balanceDue:", data.balanceDue);
  console.log("paymentMethod:", data.paymentMethod);
  console.log("nights:", data.nights, "| items:", JSON.stringify(data.items));

  if (!data.paidAmount || !data.advanceReceived || !data.balanceDue) {
    console.error("FAIL: advance/balance fields missing");
    process.exit(1);
  }
  const pdf = await generateInvoicePdf(data);
  fs.writeFileSync("/tmp/invoice-advance-test.pdf", pdf);
  console.log("PDF written:", pdf.length, "bytes -> /tmp/invoice-advance-test.pdf");
})().catch((e) => {
  console.error("ERROR:", e.message);
  process.exit(1);
});
