import { NextResponse } from "next/server";
import { getFeatureFlag } from "@/lib/settings";

// CRITICAL: opt out of Next.js static caching.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

/**
 * GET /api/feature-flags/public
 *
 * AUDIT FIX (R3): the guest-facing popups imported getFeatureFlag from
 * "@/lib/settings" — a SERVER-ONLY module (Prisma + node:crypto) that got
 * bundled into the client. In the browser the DB call always threw, the
 * catch returned the hardcoded default, and toggling FESTIVAL_POPUP /
 * FIRST_VISIT_POPUP off in /admin/system had NO effect on the live site
 * (plus every guest downloaded server code). The popups now read the
 * whitelisted UI flags from this small public endpoint instead.
 *
 * Only flags that control PUBLIC UI behavior are exposed (key → boolean).
 * The full flag list stays behind the MANAGER-only /api/feature-flags.
 */
const PUBLIC_FLAGS = [
  "FESTIVAL_POPUP",
  "FIRST_VISIT_POPUP",
  "TEMPLE_TIMINGS_WIDGET",
  "FESTIVAL_BANNER",
] as const;

export async function GET() {
  const entries = await Promise.all(
    PUBLIC_FLAGS.map(async (key) => [key, await getFeatureFlag(key)] as const),
  );
  const flags: Record<string, boolean> = {};
  for (const [key, enabled] of entries) flags[key] = enabled;
  return NextResponse.json(
    { flags },
    { headers: { "Cache-Control": "public, max-age=60" } },
  );
}
