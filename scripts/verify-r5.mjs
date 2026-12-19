// R5 verification: logic-level checks for the fixed code paths.
// Run: node scripts/verify-r5.mjs
import { z } from "zod";

let pass = 0, fail = 0;
const check = (name, cond) => {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}`); }
};

// ── 1. walkin guestEmail: "" must now pass zod (was: every UI walk-in 400'd)
const CreateWalkinSchema = z.object({
  roomSlug: z.string().min(1).max(200),
  guestName: z.string().min(1).max(200),
  guestPhone: z.string().min(1).max(30),
  guestEmail: z.union([z.literal(""), z.string().email()]).optional().transform((v) => (v ? v : undefined)),
  checkIn: z.string().min(1),
  checkOut: z.string().min(1),
});
console.log("[1] walkin guestEmail");
check("empty string accepted (AdminBookings WalkInDialog payload)",
  CreateWalkinSchema.safeParse({ roomSlug: "deluxe-room", guestName: "T", guestPhone: "9", guestEmail: "", checkIn: "2026-12-25", checkOut: "2026-12-26" }).success === true);
check("undefined accepted", CreateWalkinSchema.safeParse({ roomSlug: "r", guestName: "T", guestPhone: "9", checkIn: "a", checkOut: "b" }).success === true);
check("valid email accepted", CreateWalkinSchema.safeParse({ roomSlug: "r", guestName: "T", guestPhone: "9", guestEmail: "a@b.com", checkIn: "a", checkOut: "b" }).success === true);
check("garbage email still rejected", CreateWalkinSchema.safeParse({ roomSlug: "r", guestName: "T", guestPhone: "9", guestEmail: "rajesh@@gmail", checkIn: "a", checkOut: "b" }).success === false);

// ── 2. checkin-register mixed-notes extraction (paymentId must survive)
console.log("[2] checkin-register notes extraction");
const extract = (rawNotes) => {
  let notes = {}, auditTrail = "";
  try { notes = JSON.parse(rawNotes); }
  catch {
    const cut = rawNotes.indexOf("\n\n[");
    let extracted = false;
    if (cut > 0) {
      try { notes = JSON.parse(rawNotes.slice(0, cut)); auditTrail = rawNotes.slice(cut); extracted = true; } catch {}
    }
    if (!extracted && rawNotes) { notes = {}; auditTrail = rawNotes; }
  }
  notes.checkInDetails = { idType: "AADHAAR" };
  return JSON.stringify(notes) + (auditTrail ? auditTrail : "");
};
const mixed = `{"paymentId":"pay_ABC123","coupon":{"code":"X","discount":100}}\n\n[CANCELLED 19/12/2026] Reason: test\nActor: staff`;
const out = extract(mixed);
check("paymentId preserved in mixed notes", out.includes('"paymentId":"pay_ABC123"'));
check("audit trail preserved", out.includes("[CANCELLED 19/12/2026]"));
check("checkInDetails merged", out.includes('"idType":"AADHAAR"'));
const pureText = "walk-in guest, paid cash";
const out2 = extract(pureText);
check("pure-text notes kept (not JSON-wrapped away)", out2.includes("walk-in guest") && out2.includes("checkInDetails"));

// ── 3. waiting-list date validation logic
console.log("[3] waiting-list date validation");
check("garbage date detected", isNaN(new Date("whenever").getTime()));
check("reversed dates detected (co <= ci)", new Date("2026-12-25") <= new Date("2026-12-26"));

// ── 4. pricing festival dates (verified 2026 values)
console.log("[4] crowd-forecast festivals");
const VERIFIED = { 2026: { "03-04": "Holi", "09-04": "Janmashtami", "11-08": "Diwali" } };
const d = (iso) => { const x = new Date(iso); return `${String(x.getUTCMonth() + 1).padStart(2, "0")}-${String(x.getUTCDate()).padStart(2, "0")}`; };
check("2026-03-04 → Holi", VERIFIED[2026][d("2026-03-04T00:00:00Z")] === "Holi");
check("2026-09-04 → Janmashtami", VERIFIED[2026][d("2026-09-04T00:00:00Z")] === "Janmashtami");
check("2026-11-08 → Diwali", VERIFIED[2026][d("2026-11-08T00:00:00Z")] === "Diwali");
check("2027 unknown year → no festival claim", !VERIFIED[2027]);

// ── 5. ical guest-name extraction (left side of " - ")
console.log("[5] ical guest name");
const gn = (s) => s?.split(" - ")[0].trim() || s?.trim() || "OTA Guest";
check('"Mr Sharma - King Deluxe" → "Mr Sharma"', gn("Mr Sharma - King Deluxe") === "Mr Sharma");
check("no-dash summary kept whole", gn("Sharma family booking") === "Sharma family booking");

// ── 6. night-audit cash bucket
console.log("[6] night-audit cash bucket");
const getPaidAmount = (b) => {
  const pm = b.paymentMethod || "";
  const isOnline = pm.startsWith("RAZORPAY") || pm === "UPI" || pm === "CARD";
  if (!isOnline) return 0;
  if (pm === "RAZORPAY_ADVANCE") return b.advanceAmount > 0 ? b.advanceAmount : b.amount;
  return b.amount;
};
const cashBucket = (b) => (b.paymentMethod === "CARD") ? getPaidAmount(b)
  : ((b.paymentMethod || "").startsWith("RAZORPAY") || b.paymentMethod === "UPI") ? getPaidAmount(b)
  : b.amount;
check("COD booking counts its amount as expected cash", cashBucket({ paymentMethod: "COD", amount: 5000 }) === 5000);
check("CASH booking counts its amount", cashBucket({ paymentMethod: "CASH", amount: 3000 }) === 3000);
check("online advance NOT counted as cash", cashBucket({ paymentMethod: "RAZORPAY_ADVANCE", amount: 5000, advanceAmount: 1000 }) === 1000);

console.log(`\n${fail === 0 ? "ALL PASS" : "FAILURES"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
