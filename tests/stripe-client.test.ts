/**
 * One way to make a Stripe client, with a timeout, retries and a pinned API
 * version (docs/security/review-2026-12.md, W-5).
 *
 * Every client used to be `new Stripe(key)`: the SDK's 80-second timeout, far
 * past Stripe's ~20 seconds for a webhook answer and Vercel's function limit,
 * and whatever API version the installed SDK happened to default to.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { STRIPE_API_VERSION, STRIPE_NETWORK_RETRIES, STRIPE_TIMEOUT_MS, createStripe, stripeOptions } from "@/lib/stripe-client";

describe("createStripe", () => {
  it("gives up long before a webhook or a function would be cut off", () => {
    expect(STRIPE_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
    expect(stripeOptions()).toMatchObject({ timeout: STRIPE_TIMEOUT_MS, maxNetworkRetries: STRIPE_NETWORK_RETRIES, apiVersion: STRIPE_API_VERSION });
  });

  it("retries a dropped connection, but not so often that the retries outlast the function", () => {
    expect(STRIPE_NETWORK_RETRIES).toBeGreaterThanOrEqual(1);
    expect(STRIPE_TIMEOUT_MS * (STRIPE_NETWORK_RETRIES + 1)).toBeLessThanOrEqual(45_000);
  });

  it("keeps a test's host and port, and the shared settings with them", () => {
    expect(stripeOptions({ host: "127.0.0.1", port: 12111, protocol: "http" })).toMatchObject({
      host: "127.0.0.1",
      port: 12111,
      protocol: "http",
      timeout: STRIPE_TIMEOUT_MS,
      apiVersion: STRIPE_API_VERSION,
    });
  });

  it("pins the version webhook payloads are written against, not whatever the SDK defaults to", () => {
    expect(STRIPE_API_VERSION).toBe("2024-12-18.acacia");
    // Not in the SDK types, but it is what every request reads its settings from.
    const client = createStripe("sk_test_x") as unknown as { getApiField(key: string): unknown };
    expect(client.getApiField("version")).toBe(STRIPE_API_VERSION);
    expect(client.getApiField("timeout")).toBe(STRIPE_TIMEOUT_MS);
    expect(client.getApiField("maxNetworkRetries")).toBe(STRIPE_NETWORK_RETRIES);
  });
});

/** Every file under these folders that makes a Stripe client must use createStripe. */
const SOURCE_DIRS = ["app", "lib", "prisma"];
const ALLOWED = new Set(["lib/stripe-client.ts"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mjs)$/.test(name) ? [path] : [];
  });
}

describe("no Stripe client is made any other way", () => {
  it("has no `new Stripe(` outside lib/stripe-client.ts", () => {
    const root = process.cwd();
    const offenders = SOURCE_DIRS.flatMap((dir) => sourceFiles(join(root, dir)))
      .map((path) => relative(root, path).replace(/\\/g, "/"))
      .filter((file) => !ALLOWED.has(file) && /new Stripe\(/.test(readFileSync(join(root, file), "utf8")));
    expect(offenders).toEqual([]);
  });
});
