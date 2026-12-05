import "server-only";
import type { Payment } from "@prisma/client";
import { rawDb } from "@/lib/db";
import { getTenantDb } from "@/lib/tenant-db";
import { completePaidOrder } from "@/lib/order-completion";
import { notifyOrderPaid } from "@/lib/client-notifications";
import { createItemsForOrder } from "@/lib/redeemable";
import { createPackagesForOrder } from "@/lib/customer-packages";
import { refundDirectCharge } from "@/lib/stripe-payments";
import { reportCaught } from "@/lib/observability";

/** The parts of a succeeded PaymentIntent that settling it reads. */
export interface SucceededIntent {
  id: string;
  amount?: number | null;
  amount_received?: number | null;
  currency?: string | null;
  payment_method_types?: string[] | null;
}

/** Who found out the payment succeeded: the webhook, or the hourly cleanup after the webhook never came. */
export type SettledBy = "stripe-webhook" | "cron:cleanup";

/**
 * What applying a succeeded payment did: completed its order, left it pending
 * because less was collected than was due, refunded it because the order had
 * already failed, or nothing because it pays for no order.
 */
export type Settlement = "completed" | "short" | "refunded-late" | "no-order";

/**
 * Applies a card payment Stripe says has succeeded.
 *
 * Two callers: the `payment_intent.succeeded` webhook, and the hourly cleanup
 * when Stripe tells it an order it found still pending was in fact paid —
 * the webhook for it never arrived, or never got through
 * (docs/security/review-2026-12.md, W-1). Safe to run twice and in either
 * order: the order's PENDING→PAID claim settles it once, and items, packages
 * and the late refund are each keyed so a repeat adds nothing.
 */
export async function settleSucceededPayment(payment: Payment, intent: SucceededIntent, by: SettledBy): Promise<Settlement> {
  // The amount means nothing in the wrong currency: 50 of something else is
  // not 50 euros. Only this server creates intents, so this is defence in
  // depth, handled the same way (docs/security/review-2026-12.md, F-4).
  if (intent.currency && intent.currency.toLowerCase() !== payment.currency.toLowerCase()) {
    await reportCaught("Collected in a different currency than was due; order left pending", `${by}:wrong-currency`, {
      intent: intent.id,
      payment: payment.id,
    });
    await rawDb.payment.updateMany({
      where: { id: payment.id },
      data: { status: "PROCESSING", failureReason: `Collected in ${intent.currency.toUpperCase()}, but ${payment.currency.toUpperCase()} was due.` },
    });
    return "short";
  }

  // What was actually collected, against what the order was priced at by
  // this server. These are direct charges on the clinic's own account, so
  // the clinic can capture less than was asked for in its own dashboard;
  // that must not hand the client a paid order and collectable items.
  // Left pending rather than failed: the money is real, it is just short,
  // and somebody has to look at it.
  //
  // An intent that carries neither field is let through. Stripe always
  // sends them, and only Stripe can sign an event, so the alternative —
  // refusing on an absent field — would risk wedging real payments to
  // guard against a forgery nobody can produce.
  const collected = intent.amount_received ?? intent.amount ?? null;
  if (collected != null && collected < payment.amountCents) {
    await reportCaught("Collected less than was due; order left pending", `${by}:short-payment`, {
      intent: intent.id,
      payment: payment.id,
    });
    await rawDb.payment.updateMany({
      where: { id: payment.id },
      data: { status: "PROCESSING", failureReason: `Only ${collected} of ${payment.amountCents} was collected.` },
    });
    return "short";
  }

  const method = intent.payment_method_types?.[0] ?? null;
  await rawDb.payment.updateMany({
    where: { id: payment.id },
    data: { status: "SUCCEEDED", failureReason: null, method },
  });
  if (!payment.orderId) return "no-order";

  await completePaidOrder(getTenantDb(payment.tenantId), payment.orderId);
  const settled = await rawDb.order.findFirst({ where: { id: payment.orderId, tenantId: payment.tenantId }, select: { status: true, orderNumber: true } });
  if (settled?.status === "FAILED") {
    // Paid after the order had already given back its stock, points and
    // credit (the client gave up, or the cleanup released it). Nothing
    // is issued for it; the money goes back. Keyed by the payment, so a
    // repeated event gets Stripe's first refund rather than a second.
    await reportCaught("Payment succeeded on an order already failed; refunding in full", `${by}:late-success`, {
      intent: intent.id,
      payment: payment.id,
      order: payment.orderId,
    });
    await refundDirectCharge({
      stripeAccountId: payment.stripeAccountId!,
      paymentIntentId: intent.id,
      amountCents: payment.amountCents,
      reason: `Order ${settled.orderNumber} had already been cancelled`,
      hasApplicationFee: (payment.applicationFeeCents ?? 0) > 0,
      idempotencyKey: `late-${payment.id}`,
    });
    return "refunded-late";
  }
  // Paid for means collectable: one code per unit bought. Safe to
  // repeat, because Stripe can deliver the same event twice.
  await createItemsForOrder(payment.orderId);
  await createPackagesForOrder(payment.orderId);
  // After the order is settled, and unable to affect it: a failed
  // notification must not make Stripe retry a payment already applied.
  await notifyOrderPaid(payment.orderId, payment.amountCents).catch((err) =>
    console.error(`[${by}] order-paid notice not sent:`, err instanceof Error ? err.message : err),
  );
  return "completed";
}
