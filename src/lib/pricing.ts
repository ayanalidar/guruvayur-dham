import { db } from "@/lib/db";
import { getSetting } from "@/lib/settings";

/**
 * Dynamic Pricing Engine
 * Calculates the price for a room on a given date, applying all active rules.
 * Rules with higher priority are applied first (multiply in order).
 */

export interface PricingBreakdown {
  basePrice: number;
  finalPrice: number;
  appliedRules: Array<{ name: string; type: string; multiplier: number; adjustment: number }>;
  totalAdjustment: number;
}

export async function calculateRoomPrice(
  roomSlug: string,
  checkIn: Date,
  checkOut: Date
): Promise<{ perNightPrices: number[]; totalPrice: number; breakdown: PricingBreakdown[] }> {
  const room = await db.room.findUnique({ where: { slug: roomSlug } });
  if (!room) throw new Error("Room not found");

  const rules = await db.dynamicPricingRule.findMany({
    where: { active: true },
    orderBy: { priority: "desc" },
  });

  // Normalize to UTC midnights so date keys match the availability table
  // rows on ANY server timezone (a local-midnight key on a non-UTC server
  // would miss availability.priceOverride lookups by 5.5h).
  const ci = new Date(checkIn);
  ci.setUTCHours(0, 0, 0, 0);
  const co = new Date(checkOut);
  co.setUTCHours(0, 0, 0, 0);

  const nights = Math.ceil((co.getTime() - ci.getTime()) / (1000 * 60 * 60 * 24));
  const perNightPrices: number[] = [];
  const breakdown: PricingBreakdown[] = [];

  for (let i = 0; i < nights; i++) {
    const date = new Date(ci.getTime() + i * 24 * 60 * 60 * 1000);
    const dayOfWeek = date.getUTCDay();

    let price = room.price;
    const applied: PricingBreakdown["appliedRules"] = [];

    // Check availability table for priceOverride (manual override)
    const av = await db.availability.findUnique({
      where: { roomId_date: { roomId: room.id, date } },
    });
    if (av?.priceOverride) {
      const adj = av.priceOverride - price;
      applied.push({
        name: "Manual Override",
        type: "OVERRIDE",
        multiplier: av.priceOverride / room.price,
        adjustment: adj,
      });
      price = av.priceOverride;
    } else {
      // Apply rules.
      //
      // AUDIT FIX (R4 — same-type rule stacking): two active rules of the
      // SAME type used to stack multiplicatively — live production had both
      // "Early Bird (30+ days)" and a second "Early Bird" rule, so guests
      // got 0.9 × 0.9 = 19% off where every rule and the admin UI promised
      // 10%. Semantic now: per night, AT MOST ONE rule of each type applies
      // — the most aggressive one (lowest multiplier for discounts, highest
      // for surges; priority desc breaks ties). Different types still stack
      // (Weekend surge × Early-bird discount is intended).
      const matchesByType = new Map<string, (typeof rules)[number]>();
      for (const rule of rules) {
        // AUDIT FIX (was: OR semantics): a rule with BOTH dayOfWeek and a
        // date range applied on any matching weekday OUTSIDE its range
        // (festival surge applied every Fri/Sat all year). Every predicate
        // the rule specifies must now match (AND).
        let applies = true;

        if (rule.dayOfWeek) {
          const days = rule.dayOfWeek.split(",").map((d) => parseInt(d.trim()));
          applies = days.includes(dayOfWeek);
        }

        if (applies && rule.startDate && rule.endDate) {
          applies = date >= rule.startDate && date <= rule.endDate;
        }

        if (applies && rule.type === "LAST_MINUTE") {
          const today = new Date();
          today.setUTCHours(0, 0, 0, 0);
          const diff = Math.floor((date.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
          applies = diff <= 1;
        }

        if (applies && rule.type === "EARLY_BIRD") {
          const today = new Date();
          today.setUTCHours(0, 0, 0, 0);
          const diff = Math.floor((date.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
          applies = diff >= 30;
        }

        if (applies && rule.roomType && rule.roomType !== room.type) applies = false;

        if (applies) {
          const prev = matchesByType.get(rule.type);
          if (!prev) {
            matchesByType.set(rule.type, rule);
          } else {
            const moreAggressive =
              rule.multiplier < 1
                ? rule.multiplier < prev.multiplier // discount: biggest cut wins
                : rule.multiplier > prev.multiplier; // surge: biggest hike wins
            if (moreAggressive || (rule.multiplier === prev.multiplier && rule.priority > prev.priority)) {
              matchesByType.set(rule.type, rule);
            }
          }
        }
      }

      // Apply the surviving per-type winners in priority order (desc) —
      // same ordering the breakdown always reported.
      for (const rule of [...matchesByType.values()].sort((a, b) => b.priority - a.priority)) {
        const before = price;
        price = Math.round(price * rule.multiplier);
        applied.push({
          name: rule.name,
          type: rule.type,
          multiplier: rule.multiplier,
          adjustment: price - before,
        });
      }
    }

    // Don't let price go below 50% of base (sanity floor)
    if (price < room.price * 0.5) price = Math.round(room.price * 0.5);

    perNightPrices.push(price);
    breakdown.push({
      basePrice: room.price,
      finalPrice: price,
      appliedRules: applied,
      totalAdjustment: price - room.price,
    });
  }

  const totalPrice = perNightPrices.reduce((s, p) => s + p, 0);
  return { perNightPrices, totalPrice, breakdown };
}

/**
 * Coupon Validator
 */
export interface CouponResult {
  valid: boolean;
  message: string;
  discount: number;
  coupon?: { code: string; description: string; type: string; value: number };
}

export async function validateCoupon(code: string, bookingAmount: number): Promise<CouponResult> {
  const coupon = await db.coupon.findUnique({ where: { code: code.toUpperCase() } });
  if (!coupon) {
    return { valid: false, message: "Invalid coupon code", discount: 0 };
  }
  if (!coupon.active) {
    return { valid: false, message: "This coupon is no longer active", discount: 0 };
  }
  const now = new Date();
  // AUDIT FIX: validTo is a DATE (admins pick "2026-12-31"), stored as UTC
  // midnight. The old `now > validTo` killed the coupon at 00:00:01 on its
  // LAST valid day. Treat validTo as inclusive through the end of that day
  // (UTC+24h covers the full IST day too: IST is ahead of UTC).
  const validFromStart = coupon.validFrom;
  const validToEnd = new Date(coupon.validTo.getTime() + 24 * 60 * 60 * 1000 - 1);
  if (now < validFromStart || now > validToEnd) {
    return { valid: false, message: "Coupon has expired or not yet valid", discount: 0 };
  }
  if (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) {
    return { valid: false, message: "Coupon usage limit reached", discount: 0 };
  }
  if (bookingAmount < coupon.minBooking) {
    return {
      valid: false,
      message: `Minimum booking amount ₹${coupon.minBooking} required (your booking is ₹${bookingAmount})`,
      discount: 0,
    };
  }

  let discount = 0;
  if (coupon.type === "PERCENTAGE") {
    discount = Math.round((bookingAmount * coupon.value) / 100);
    if (coupon.maxDiscount && discount > coupon.maxDiscount) {
      discount = coupon.maxDiscount;
    }
  } else if (coupon.type === "FLAT") {
    discount = coupon.value;
  }

  return {
    valid: true,
    message: `Coupon applied · you save ₹${discount}`,
    discount,
    coupon: {
      code: coupon.code,
      description: coupon.description,
      type: coupon.type,
      value: coupon.value,
    },
  };
}

/**
 * Mark coupon as used (increment usedCount) - atomic conditional update.
 *
 * SECURITY (Round 3 S21 fix): uses updateMany with a `usedCount < usageLimit`
 * condition instead of read-then-increment. Two concurrent bookings for a
 * coupon with usageLimit=10, usedCount=9 would both pass validateCoupon()
 * and both increment → usedCount=11, breaking the limit. With updateMany,
 * only one succeeds; the other gets count=0 and we throw to abort.
 *
 * @throws Error("COUPON_LIMIT_REACHED") if the coupon's usage limit is hit.
 */
export async function markCouponUsed(code: string): Promise<void> {
  const upperCode = code.toUpperCase();
  // First fetch the coupon to get usageLimit (we need it for the conditional).
  const coupon = await db.coupon.findUnique({ where: { code: upperCode } });
  if (!coupon) {
    throw new Error("COUPON_NOT_FOUND");
  }
  // If no limit (usageLimit=0 means unlimited), just increment.
  if (coupon.usageLimit <= 0) {
    await db.coupon.update({
      where: { code: upperCode },
      data: { usedCount: { increment: 1 } },
    });
    return;
  }
  // Conditional update - only increments if under the limit.
  const result = await db.coupon.updateMany({
    where: {
      code: upperCode,
      usedCount: { lt: coupon.usageLimit },
    },
    data: { usedCount: { increment: 1 } },
  });
  if (result.count === 0) {
    // Race lost - another booking grabbed the last usage slot.
    throw new Error("COUPON_LIMIT_REACHED");
  }
}

/**
 * Check if early-bird campaign is active for given dates
 */
export async function checkEarlyBirdCampaign(checkIn: Date): Promise<{ active: boolean; discountPercent: number; campaignName?: string }> {
  const today = new Date();
  const campaign = await db.earlyBirdCampaign.findFirst({
    where: {
      active: true,
      bookingWindowStart: { lte: today },
      bookingWindowEnd: { gte: today },
    },
    // AUDIT FIX: no orderBy → overlapping active campaigns picked
    // non-deterministically per request. Newest first is deterministic.
    orderBy: { createdAt: "desc" },
  });
  if (!campaign) return { active: false, discountPercent: 0 };
  if (checkIn >= campaign.startDate && checkIn <= campaign.endDate) {
    return {
      active: true,
      discountPercent: campaign.discountPercent,
      campaignName: campaign.name,
    };
  }
  return { active: false, discountPercent: 0 };
}

/**
 * Estimate crowd level based on bookings + festival calendar
 */
export async function getCrowdForecast(date: Date): Promise<{ level: string; percentage: number; reason: string }> {
  // AUDIT FIX (R4): getDay() is the LOCAL weekday — on an IST server every
  // UTC-midnight date reported Sunday (IST 05:30). Use the UTC weekday to
  // match how stay dates are keyed everywhere else.
  const day = date.getUTCDay();
  const isWeekend = day === 5 || day === 6 || day === 0;

  // Count bookings for that day
  const bookings = await db.booking.count({
    where: {
      checkIn: { lte: date },
      checkOut: { gt: date },
      status: { in: ["CONFIRMED", "CHECKED_IN"] },
    },
  });

  const totalRooms = await db.room.aggregate({ _sum: { totalUnits: true } });
  const occupancyPct = totalRooms._sum.totalUnits
    ? Math.round((bookings / totalRooms._sum.totalUnits) * 100)
    : 0;

  // Check festival dates (crowd-forecast + surge trigger).
  // AUDIT FIX (R5 — two bugs):
  //  (a) getMonth()/getDate() are LOCAL getters — inconsistent with the
  //      getUTCDay() fix above (an IST server shifted the festival check
  //      −5:30h). UTC getters now, matching how stay dates are keyed.
  //  (b) Every hardcoded festival date was wrong (they were neither 2025
  //      nor 2026 dates). Replaced with VERIFIED 2026 dates (drikpanchang /
  //      timeanddate) and made the map YEAR-AWARE: for years not in the
  //      table the widget falls back to occupancy-only forecasting instead
  //      of claiming a festival on a wrong date. Operators can override via
  //      the CROWD_FESTIVALS setting (JSON: {"2027": {"03-22": "Holi"}}).
  const year = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dom = String(date.getUTCDate()).padStart(2, "0");
  const key = `${mm}-${dom}`;
  const VERIFIED_FESTIVALS: Record<number, Record<string, string>> = {
    2026: {
      "03-04": "Holi",            // Wed 4 Mar 2026 (drikpanchang)
      "09-04": "Janmashtami",     // Fri 4 Sep 2026 (drikpanchang / TOI)
      "11-08": "Diwali",          // Sun 8 Nov 2026 (timeanddate)
    },
  };
  let festival = VERIFIED_FESTIVALS[year]?.[key] || "";
  if (!festival) {
    try {
      const custom = await getSetting("CROWD_FESTIVALS");
      if (custom) {
        const parsed = JSON.parse(custom);
        festival = parsed?.[year]?.[key] || "";
      }
    } catch {
      // unparseable setting — ignore
    }
  }

  if (festival) {
    return { level: "Very High", percentage: 95, reason: `${festival} festival` };
  }
  if (occupancyPct >= 80) return { level: "High", percentage: occupancyPct, reason: "High booking demand" };
  if (isWeekend) return { level: "Moderate-High", percentage: 65, reason: "Weekend" };
  if (occupancyPct >= 50) return { level: "Moderate", percentage: occupancyPct, reason: "Moderate bookings" };
  return { level: "Low", percentage: Math.max(occupancyPct, 20), reason: "Weekday, low demand" };
}
