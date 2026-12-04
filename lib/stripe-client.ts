import Stripe from "stripe";

/**
 * The one place a Stripe client is made (docs/security/review-2026-12.md,
 * W-5). tests/stripe-client.test.ts fails for any `new Stripe(` elsewhere.
 *
 * No "server-only" import, so the one-off scripts under prisma/ can use it
 * too; it holds no key of its own and reads nothing from the environment.
 */

/**
 * The API version every request is made against, and so the shape of every
 * object this app reads back. Pinned here rather than left to the installed
 * SDK, so an upgrade cannot quietly change what a field holds. Moving it is a
 * deliberate change: read Stripe's changelog between the two versions,
 * especially for Charge, Invoice and Subscription, which the webhook reads.
 *
 * The webhook endpoints in the Stripe dashboard have their own version, which
 * decides the shape of event payloads; keep them on this one.
 */
export const STRIPE_API_VERSION = "2024-12-18.acacia" as const satisfies Stripe.LatestApiVersion;

/**
 * How long one request may take. The SDK's default is 80 seconds — longer
 * than Stripe waits for a webhook answer (~20s) and longer than a Vercel
 * function lives — so a slow Stripe used to mean a function killed mid-wait,
 * a webhook claim held for five minutes, and a checkout that spun.
 */
export const STRIPE_TIMEOUT_MS = 10_000;

/**
 * Retries on a dropped connection or a 5xx/409. The SDK sends the same
 * idempotency key on every retry (and adds one to a POST that has none), so a
 * retried create or refund is never made twice.
 */
export const STRIPE_NETWORK_RETRIES = 2;

/** The shared settings, with a caller's own on top (tests point the host at a local server). */
export function stripeOptions(overrides: Stripe.StripeConfig = {}): Stripe.StripeConfig {
  return { apiVersion: STRIPE_API_VERSION, timeout: STRIPE_TIMEOUT_MS, maxNetworkRetries: STRIPE_NETWORK_RETRIES, ...overrides };
}

export function createStripe(key: string, overrides?: Stripe.StripeConfig): Stripe {
  return new Stripe(key, stripeOptions(overrides));
}
