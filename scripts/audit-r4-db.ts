// R4 AUDIT: read-only DB inspection
import { PrismaClient } from "@prisma/client";
const db = new PrismaClient();

async function main() {
  console.log("=== DynamicPricingRule (active) ===");
  const rules = await db.dynamicPricingRule.findMany({ where: { active: true }, orderBy: { priority: "desc" } });
  for (const r of rules) {
    console.log(`#${r.id.slice(-6)} "${r.name}" type=${r.type} mult=${r.multiplier} prio=${r.priority} dow=${r.dayOfWeek ?? "-"} range=${r.startDate?.toISOString().slice(0,10) ?? "-"}..${r.endDate?.toISOString().slice(0,10) ?? "-"} roomType=${r.roomType ?? "ALL"}`);
  }
  console.log("\n=== FeatureFlags ===");
  const flags = await db.featureFlag.findMany();
  for (const f of flags) console.log(`${f.enabled ? "ON " : "OFF"} ${f.key}`);
  console.log("\n=== Rooms (active status) ===");
  const rooms = await db.room.findMany({ select: { slug: true, active: true, totalUnits: true, price: true } });
  for (const r of rooms) console.log(`${r.active ? "ACTIVE" : "INACTIVE"} ${r.slug} units=${r.totalUnits} price=${r.price}`);
  console.log("\n=== Coupons ===");
  const coupons = await db.coupon.findMany({ select: { code: true, active: true, type: true, value: true, usedCount: true, usageLimit: true, validTo: true } });
  for (const c of coupons) console.log(`${c.active ? "ON " : "OFF"} ${c.code} ${c.type}/${c.value} used=${c.usedCount}/${c.usageLimit} validTo=${c.validTo.toISOString().slice(0, 10)}`);
  console.log("\n=== EarlyBirdCampaigns ===");
  const ebs = await db.earlyBirdCampaign.findMany();
  for (const e of ebs) console.log(`${e.active ? "ON " : "OFF"} "${e.name}" ${e.discountPercent}% stay=${e.startDate?.toISOString().slice(0,10)}..${e.endDate?.toISOString().slice(0,10)} window=${e.bookingWindowStart?.toISOString().slice(0,10)}..${e.bookingWindowEnd?.toISOString().slice(0,10)}`);
  console.log("\n=== Booking status counts ===");
  const g = await db.booking.groupBy({ by: ["status"], _count: true });
  for (const s of g) console.log(`${s.status}: ${s._count}`);
  console.log("\n=== Negative availability check ===");
  const neg = await db.availability.findMany({ where: { available: { lt: 0 } }, take: 10 });
  console.log("negative rows:", neg.length);
  const overCap = await db.availability.findMany({ where: { available: { gt: 999 } }, take: 5 });
  console.log("rows >999:", overCap.length);
  console.log("\n=== QUEUED notifications (last 48h) ===");
  const qn = await db.notification.count({ where: { status: "QUEUED", createdAt: { gte: new Date(Date.now() - 48 * 3600e3) } } });
  console.log("queued(48h):", qn);
  const stuckCancelling = await db.booking.count({ where: { status: "CANCELLING" } });
  console.log("stuck CANCELLING bookings:", stuckCancelling);
  const overdueReminders = await db.reminder.count({ where: { sent: false, scheduledFor: { lt: new Date() } } });
  console.log("overdue unsent reminders:", overdueReminders);
}
main().catch(e => { console.error(e); process.exit(1); }).finally(() => db.$disconnect());
