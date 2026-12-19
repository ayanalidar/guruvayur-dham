// Verify R4-2: same-type rules must not stack (replicates the new selection logic)
const rules = [
  { name: "Weekend Surge", type: "WEEKEND", multiplier: 1.3, priority: 10, dayOfWeek: "5,6" },
  { name: "Early Bird (30+ days)", type: "EARLY_BIRD", multiplier: 0.9, priority: 7 },
  { name: "Early Bird", type: "EARLY_BIRD", multiplier: 0.9, priority: 3 }, // duplicate, live in prod DB
];
const dayOfWeek = 1; // Monday — early bird only
const date = new Date("2027-03-01T00:00:00.000Z");
const today = new Date("2026-12-19T00:00:00.000Z");
const diff = Math.floor((date.getTime() - today.getTime()) / 86400000); // 72 >= 30

function select(rules) {
  const byType = new Map();
  for (const rule of rules) {
    let applies = true;
    if (rule.dayOfWeek) applies = rule.dayOfWeek.split(",").map(d => parseInt(d.trim())).includes(dayOfWeek);
    if (applies && rule.type === "EARLY_BIRD") applies = diff >= 30;
    if (applies) {
      const prev = byType.get(rule.type);
      if (!prev) byType.set(rule.type, rule);
      else {
        const moreAggressive = rule.multiplier < 1 ? rule.multiplier < prev.multiplier : rule.multiplier > prev.multiplier;
        if (moreAggressive || (rule.multiplier === prev.multiplier && rule.priority > prev.priority)) byType.set(rule.type, rule);
      }
    }
  }
  return [...byType.values()].sort((a, b) => b.priority - a.priority);
}

const winners = select(rules);
let price = 2450;
const applied = [];
for (const r of winners) { const before = price; price = Math.round(price * r.multiplier); applied.push(`${r.name} ×${r.multiplier} (${before}→${price})`); }

console.log("Applied rules:", applied);
console.log("Final price:", price);
const pass = price === 2205 && applied.length === 1; // single 0.9 → 2205 (was 1985 = 0.9×0.9)
console.log(pass ? "PASS — duplicate EARLY_BIRD no longer stacks (2450 → 2205, not 1985)" : "FAIL");
process.exit(pass ? 0 : 1);
