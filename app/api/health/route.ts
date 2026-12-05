import { NextResponse } from "next/server";
import { rawDb } from "@/lib/db";
import { missingSettings } from "@/lib/config-check";

export const dynamic = "force-dynamic";

/**
 * Liveness + database readiness for uptime monitors and load balancers.
 * Reveals nothing beyond that — no versions, hosts, values or errors — except,
 * on production, the names of setting groups that are missing ("push",
 * "stripe-webhook"; lib/config-check.ts). Then the answer is still 200, since
 * the site is up, but says "degraded", so a monitor checking for "ok" alerts
 * on a lost key instead of a client finding it first
 * (docs/security/review-2026-12.md, E-1).
 */
export async function GET() {
  try {
    await rawDb.$queryRaw`SELECT 1`;
    const missing = missingSettings().map((g) => g.group);
    return NextResponse.json(missing.length ? { status: "degraded", missing } : { status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ status: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
