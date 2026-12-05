import "server-only";
import type Stripe from "stripe";
import { rawDb } from "@/lib/db";
import { createStripe } from "@/lib/stripe-client";
import { applicationFeeCents } from "@/lib/platform-fee";
import { isStripeConfigured, StripeNotConfiguredError } from "@/lib/stripe-connect";
import type { Currency } from "@/lib/currency";
import { isRealProduction } from "@/lib/deploy-env";

/**
 * Client payments as *direct charges* on the clinic's own connected account:
 * the money lands in the clinic's balance, the clinic is the merchant of
 * record, and the platform takes its cut as an application fee.
 *
 * Nothing here completes a payment. The client confirms it in the browser with
 * the Payment Element, and the webhook is what marks an order paid — a browser
 * can be closed mid-payment, and bank methods finish minutes later.
 */

export class ClinicNotAcceptingPaymentsError extends Error {
  constructor(message = "This clinic can't take card payments yet. Please pay at the clinic, or try again later.") {
    super(message);
  }
}

export function stripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new StripeNotConfiguredError();
  return createStripe(key);
}

/**
 * Whether real card payments should run for this clinic.
 *
 * With no Stripe keys (local development and the demo) checkout keeps using the
 * mock provider, so the app stays usable. Once Stripe is configured, a clinic
 * can only take payments when Stripe has actually enabled charges on its
 * account — ONBOARDING or PENDING_VERIFICATION is not enough.
 */
export async function clinicPaymentMode(tenantId: string): Promise<
  { mode: "mock" } | { mode: "stripe"; stripeAccountId: string } | { mode: "blocked"; reason: string }
> {
  if (!isStripeConfigured()) {
    // No Stripe key. On a developer's machine and on staging that means the
    // mock provider, which approves everything — that is what it is for. In
    // real production it must never mean that: a key that is missing, mistyped
    // or mid-rotation would turn every checkout into a completed sale with no
    // money behind it, and nothing would say so
    // (docs/security/review-2026-11.md, P-2). There, no key means no payments.
    if (isRealProduction()) {
      console.error("[payments] STRIPE_SECRET_KEY is not set in production: card payments are refused until it is.");
      return { mode: "blocked", reason: "This clinic can't take card payments right now. Please try again later." };
    }
    return { mode: "mock" };
  }
  const clinic = await rawDb.tenant.findUnique({
    where: { id: tenantId },
    select: { stripeAccountId: true, stripeStatus: true, stripeChargesEnabled: true },
  });
  if (!clinic?.stripeAccountId || clinic.stripeStatus !== "ACTIVE" || !clinic.stripeChargesEnabled) {
    return {
      mode: "blocked",
      reason:
        clinic?.stripeAccountId && clinic.stripeStatus === "PENDING_VERIFICATION"
          ? "This clinic is still being verified by Stripe, so it can't take card payments yet."
          : "This clinic can't take card payments yet.",
    };
  }
  return { mode: "stripe", stripeAccountId: clinic.stripeAccountId };
}

export interface DirectChargeResult {
  paymentIntentId: string;
  clientSecret: string;
  applicationFeeCents: number;
  publishableKey: string | null;
  stripeAccountId: string;
}

/**
 * Which payment methods a PaymentIntent may offer, by currency.
 *
 * EUR is left to Stripe's own dynamic selection — automatic_payment_methods
 * is what offers iDEAL, Wero, Bancontact, Klarna, card and the wallets
 * together, and none of those bank-redirect methods settle in anything but
 * EUR anyway, so Stripe would never offer them for another currency even
 * without this function.
 *
 * The one case Stripe doesn't rule out by itself: Klarna also works in USD
 * and GBP, but this clinic chose not to price in EUR, so it's kept off
 * explicitly. Card (and the wallets that ride on it, Apple Pay/Google Pay)
 * still work for every currency.
 */
export function paymentIntentMethodParams(
  currency: Currency,
): Pick<Stripe.PaymentIntentCreateParams, "automatic_payment_methods" | "payment_method_types"> {
  if (currency === "EUR") return { automatic_payment_methods: { enabled: true } };
  return { payment_method_types: ["card"] };
}

/**
 * A PaymentIntent on the clinic's account. `idempotencyKey` (the order id)
 * means a double-submitted checkout reuses the same intent instead of charging
 * twice.
 */
export async function createDirectCharge(params: {
  stripeAccountId: string;
  amountCents: number;
  subtotalCents: number;
  currency: Currency;
  description: string;
  metadata: Record<string, string>;
  idempotencyKey: string;
}): Promise<DirectChargeResult> {
  const fee = applicationFeeCents({ subtotalCents: params.subtotalCents, chargedCents: params.amountCents });
  const intent = await stripe().paymentIntents.create(
    {
      amount: params.amountCents,
      currency: params.currency.toLowerCase(),
      ...paymentIntentMethodParams(params.currency),
      description: params.description,
      metadata: params.metadata,
      ...(fee > 0 ? { application_fee_amount: fee } : {}),
    },
    { stripeAccount: params.stripeAccountId, idempotencyKey: params.idempotencyKey },
  );
  if (!intent.client_secret) throw new Error("Stripe returned a payment without a client secret.");
  return {
    paymentIntentId: intent.id,
    clientSecret: intent.client_secret,
    applicationFeeCents: fee,
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY ?? null,
    stripeAccountId: params.stripeAccountId,
  };
}

/**
 * Stops a payment the client never finished, so it cannot succeed later.
 *
 * Returns what the payment now is: "cancelled" (it can no longer take money,
 * including when it already was), or "succeeded" / "processing" when it is too
 * late to stop — the money is taken or on its way, and the webhook decides
 * what happens to the order. Only "cancelled" makes it safe to release an
 * order's stock, points and credit (docs/security/review-2026-11-pass2.md, P-8).
 */
export async function cancelDirectCharge(params: {
  stripeAccountId: string;
  paymentIntentId: string;
}): Promise<"cancelled" | "succeeded" | "processing"> {
  const intent = await stripe().paymentIntents.retrieve(params.paymentIntentId, {}, { stripeAccount: params.stripeAccountId });
  if (intent.status === "canceled") return "cancelled";
  if (intent.status === "succeeded") return "succeeded";
  if (intent.status === "processing") return "processing";
  const cancelled = await stripe().paymentIntents.cancel(params.paymentIntentId, { cancellation_reason: "abandoned" }, { stripeAccount: params.stripeAccountId });
  return cancelled.status === "canceled" ? "cancelled" : cancelled.status === "succeeded" ? "succeeded" : "processing";
}

/**
 * A payment on the clinic's account as Stripe has it now: what settling a
 * succeeded payment reads (lib/payment-settlement.ts).
 */
export async function retrieveDirectCharge(params: {
  stripeAccountId: string;
  paymentIntentId: string;
}): Promise<{ id: string; status: string; amount: number; amount_received: number; currency: string; payment_method_types: string[] }> {
  const intent = await stripe().paymentIntents.retrieve(params.paymentIntentId, {}, { stripeAccount: params.stripeAccountId });
  return {
    id: intent.id,
    status: intent.status,
    amount: intent.amount,
    amount_received: intent.amount_received,
    currency: intent.currency,
    payment_method_types: intent.payment_method_types,
  };
}

/**
 * Refunds a charge on the clinic's account, giving back the platform's fee in
 * proportion. Without `refund_application_fee` the clinic would refund the
 * client in full while the platform kept its cut.
 */
export async function refundDirectCharge(params: {
  stripeAccountId: string;
  paymentIntentId: string;
  amountCents: number;
  reason?: string;
  hasApplicationFee: boolean;
  /**
   * Identifies this one refund attempt, so a retried or double-submitted
   * request gets back the refund Stripe already made rather than a second one.
   */
  idempotencyKey?: string;
  /**
   * Our Refund row's id, kept on the refund at Stripe. It is how a refund
   * whose answer never reached us is found again (findDirectRefund).
   */
  refundId?: string;
}): Promise<{ providerRefundId: string; status: RefundState }> {
  const refund = await stripe().refunds.create(
    {
      payment_intent: params.paymentIntentId,
      amount: params.amountCents,
      ...(params.hasApplicationFee ? { refund_application_fee: true } : {}),
      ...(params.reason || params.refundId
        ? { metadata: { ...(params.reason ? { reason: params.reason } : {}), ...(params.refundId ? { refundId: params.refundId } : {}) } }
        : {}),
    },
    { stripeAccount: params.stripeAccountId, ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}) },
  );
  return { providerRefundId: refund.id, status: refundStateOf(refund.status) };
}

export type RefundState = "PENDING" | "SUCCEEDED" | "FAILED";

/** Stripe's refund status as ours: a cancelled refund gave nothing back, like a failed one. */
export function refundStateOf(status: string | null | undefined): RefundState {
  if (status === "succeeded") return "SUCCEEDED";
  if (status === "failed" || status === "canceled") return "FAILED";
  return "PENDING";
}

/**
 * Whether an error from Stripe means Stripe refused the request, so nothing
 * was done: a bad request, a card error, or any 4xx other than a conflict
 * (409) or a rate limit (429). A timeout, a dropped connection or a 5xx is
 * not a refusal — the request may well have gone through
 * (docs/security/review-2026-12.md, M-4).
 */
export function stripeRefused(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { type, statusCode } = err as { type?: unknown; statusCode?: unknown };
  if (type === "StripeInvalidRequestError" || type === "StripeCardError") return true;
  return typeof statusCode === "number" && statusCode >= 400 && statusCode < 500 && statusCode !== 409 && statusCode !== 429;
}

/**
 * The refund at Stripe that one of our Refund rows asked for, if Stripe has
 * one: matched by its id when we have it, otherwise by the row id we sent as
 * `metadata.refundId`. Null when Stripe has no such refund, which means it was
 * never made. Throws when Stripe can't be asked.
 */
export async function findDirectRefund(params: {
  stripeAccountId: string;
  paymentIntentId: string;
  refundId: string;
  providerRefundId?: string | null;
}): Promise<{ providerRefundId: string; status: RefundState } | null> {
  for await (const refund of stripe().refunds.list({ payment_intent: params.paymentIntentId, limit: 100 }, { stripeAccount: params.stripeAccountId })) {
    if ((params.providerRefundId && refund.id === params.providerRefundId) || refund.metadata?.refundId === params.refundId) {
      return { providerRefundId: refund.id, status: refundStateOf(refund.status) };
    }
  }
  return null;
}
