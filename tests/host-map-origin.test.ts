/**
 * The middleware asks for the clinic host map at this deployment's own
 * address, never at the request's Host header, which the caller chooses
 * (docs/security/review-2026-12.md, F-1). Checked in the source: the
 * middleware runs in the edge runtime and isn't loaded by these tests.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

describe("where the middleware reads the host map", () => {
  const source = readFileSync("middleware.ts", "utf8");
  const lookup = source.slice(source.indexOf("async function clinicSlugForHost"), source.indexOf("function rememberClinic"));

  it("builds the URL from APP_URL", () => {
    expect(lookup).toContain("new URL(CLINIC_HOSTS_PATH, appUrl())");
  });

  it("never from the request", () => {
    expect(lookup).not.toMatch(/req\.|nextUrl|headers\.get\(["']host/);
  });
});
