import "server-only";
import type Stripe from "stripe";
import { rawDb } from "@/lib/db";
import { getTenantDb } from "@/lib/tenant-db";
import { releaseFailedOrder } from "@/lib/order-completion";
import { disconnectClinicAccount, syncClinicFromAccount } from "@/lib/stripe-connect";
import { clinicCheckoutDomains, domainsApi, registerApplePayDomains } from "@/lib/apple-pay-domains";
import {
  notifyMembershipActive,
  notifyMembershipPaymentFailed,
  notifyRefundProcessed,
} from "@/lib/client-notifications";
import { recordActivity } from "@/lib/activity";
import { graceEndsAt } from "@/lib/membership-status";
import { adjustAccountCredit } from "@/lib/account-credit";
import { voidItemsForOrder } from "@/lib/redeemable";
import { stripe } from "@/lib/stripe-payments";
import { reportCaught } from "@/lib/observability";
import { settleSucceededPayment } from "@/lib/payment-settlement";
import { LOCKED_CLAIM, lockRow } from "@/lib/row-lock";
import { recordStripeRefund } from "@/lib/refunds";
import { currentSubscription } from "@/lib/memberships-billing";

/**
 * What each Stripe event does to our records. Split out of the route so the
 * tests can hand it events directly.
 *
 * Every handler is safe to run twice: Stripe retries, and a webhook can be
 * delivered more than once. `alreadyProcessed` stops the common case, and each
 * write is conditional so a race between two deliveries still settles once.
 */

/**
 * How long a claim is assumed to belong to a handler that is still working.
 *
 * Above Stripe's own 25-second limit for a response, and above the time our
 * slowest handler can take, so a claim older than this belongs to an instance
 * that is gone rather than one still running.
 */
const CLAIM_HOLDS_FOR_MS = 5 * 60 * 1000;

/**
 * True when this event is not ours to handle — already finished, or claimed
 * by a delivery that could still be working on it. Claims it otherwise.
 *
 * The claim is written before the handler runs, so two simultaneous
 * deliveries cannot both act. But a claim is not proof of completion: an
 * instance can be killed mid-handler, and that used to leave the event
 * answered "already done" for every later retry, with the order stuck
 * unpaid. So a claim nobody stamped, old enough that no handler can still be
 * running, is taken over by the next retry.
 */
export async function alreadyProcessed(event: Stripe.Event): Promise<boolean> {
  try {
    await rawDb.processedStripeEvent.create({ data: { id: event.id, type: event.type, accountId: event.account ?? null } });
    return false;
  } catch {
    // Unique violation: this event has been claimed before.
    const stale = new Date(Date.now() - CLAIM_HOLDS_FOR_MS);
    const takenOver = await rawDb.processedStripeEvent.updateMany({
      where: { id: event.id, completedAt: null, processedAt: { lt: stale } },
      data: { processedAt: new Date() },
    });
    // Exactly one retry wins the take-over; anyone else steps back.
    return takenOver.count === 0;
  }
}

/** Stamps a claim as finished, so no later retry re-runs it. */
export async function markProcessed(eventId: string): Promise<void> {
  await rawDb.processedStripeEvent.updateMany({ where: { id: eventId }, data: { completedAt: new Date() } });
}

/**
 * Undoes the claim, so a handler that failed outright is retried by Stripe
 * immediately rather than waiting out the claim.
 */
export async function forgetProcessed(eventId: string): Promise<void> {
  await rawDb.processedStripeEvent.deleteMany({ where: { id: eventId } });
}

/**
 * The payment an event is about, looked up across every clinic — the intent id
 * is what ties an event to a payment, and it is Stripe's to issue.
 *
 * `event.account` is the connected account the event came from, and a payment
 * is only that event's business if it was charged there. Stripe signs the
 * event, so a mismatch is not something an attacker can arrange; the check is
 * here so that one clinic's event can never reach another clinic's records
 * through a mistake of ours, and so a mismatch is loud rather than silent.
 */
async function paymentFor(paymentIntentId: string | null | undefined, event?: Stripe.Event) {
  if (!paymentIntentId) return null;
  const payment = await rawDb.payment.findFirst({ where: { providerPaymentId: paymentIntentId } });
  if (!payment) return null;

  const from = event?.account;
  if (from && payment.stripeAccountId && payment.stripeAccountId !== from) {
    await reportCaught("Event came from a different connected account than the payment; ignored", "stripe-webhook:account-mismatch", {
      event: event!.id,
      type: event!.type,
      from,
      payment: payment.id,
      chargedOn: payment.stripeAccountId,
    });
    return null;
  }
  return payment;
}

function intentId(charge: Stripe.Charge): string | null {
  return typeof charge.payment_intent === "string" ? charge.payment_intent : (charge.payment_intent?.id ?? null);
}

/**
 * Apple Pay domain registration is a convenience, not part of the event. If it
 * fails the clinic still takes card payments, so it must never make the webhook
 * return an error — that would have Stripe retry the whole event.
 */
async function registerDomainsQuietly(stripeAccountId: string): Promise<void> {
  try {
    // Including the clinic's own domain, if it has one. Apple Pay appears
    // only on a registered host, so a clinic whose clients check out at
    // app.clinicname.nl needs that registered on its own account as well as
    // the shared one.
    const clinic = await rawDb.tenant.findFirst({
      where: { stripeAccountId },
      select: { domains: { where: { type: "CLIENT", status: "VERIFIED" }, select: { host: true } } },
    });
    const domains = clinicCheckoutDomains(clinic?.domains[0]?.host ?? null);
    const results = await registerApplePayDomains(domainsApi(stripe()), stripeAccountId, domains);
    for (const result of results.filter((r) => r.status === "failed")) {
      console.error(`[stripe-webhook] Apple Pay domain ${result.domain} not registered for ${stripeAccountId}: ${result.error}`);
    }
  } catch (err) {
    console.error(`[stripe-webhook] Apple Pay domains skipped for ${stripeAccountId}:`, err instanceof Error ? err.message : err);
  }
}

/** The subscription an invoice belongs to, across Stripe's API versions. */
function subscriptionIdOf(invoice: Stripe.Invoice): string | null {
  const direct = (invoice as unknown as Record<string, unknown>).subscription;
  if (typeof direct === "string") return direct;
  if (direct && typeof direct === "object" && "id" in direct) return String((direct as { id: string }).id);
  // Newer versions hang it off the invoice's line items instead.
  for (const line of invoice.lines?.data ?? []) {
    const onLine = (line as unknown as Record<string, unknown>).subscription;
    if (typeof onLine === "string") return onLine;
    const parent = (line as unknown as { parent?: { subscription_item_details?: { subscription?: string } } }).parent;
    if (parent?.subscription_item_details?.subscription) return parent.subscription_item_details.subscription;
  }
  return null;
}

/**
 * A membership period that has been paid for.
 *
 * Idempotent in the way that matters: the included credit is granted against
 * this invoice's id, so Stripe delivering the same invoice twice cannot hand
 * out the credit twice.
 *
 * All-or-nothing: the period, the CHARGE billing event that marks the
 * invoice as handled, the credit, the plan's running total and the
 * CREDIT_GRANT event commit in one transaction, under a lock on the
 * membership's row. A failure anywhere rolls all of it back, so Stripe's
 * retry finds no marker and does the whole thing. The marker used to be
 * written first and the rest after it, one write at a time; a failure in
 * between made the retry skip the credit for good
 * (docs/security/review-2026-12.md, M-3). The lock makes simultaneous
 * deliveries of one invoice wait for each other, so only one finds no marker.
 */
async function activateMembershipPeriod(subscriptionId: string, invoice: Stripe.Invoice, event: Stripe.Event): Promise<void> {
  const membership = await rawDb.customerMembership.findFirst({
    where: { stripeSubscriptionId: subscriptionId },
    include: { membershipPlan: { select: { name: true, includedCreditCents: true } } },
  });
  if (!membership) return;
  // A membership that is over stays over. A final invoice settling after a
  // cancellation is money owed for a period already had, not a reason to
  // start the plan up again behind the client's back.
  if (membership.status === "CANCELLED" || membership.status === "EXPIRED") {
    console.error(`[stripe-webhook] invoice for ${subscriptionId} ignored: membership ${membership.id} is ${membership.status}`);
    return;
  }

  const line = invoice.lines?.data?.[0];
  const start = line?.period?.start ? new Date(line.period.start * 1000) : new Date(event.created * 1000);
  const end = line?.period?.end ? new Date(line.period.end * 1000) : membership.currentPeriodEnd;
  const paidCents = invoice.amount_paid ?? 0;
  const invoiceId = invoice.id ?? `evt-${event.id}`;

  const wasOff = membership.status !== "ACTIVE" && membership.status !== "TRIAL";

  const tenantId = membership.tenantId;
  const credit = membership.membershipPlan?.includedCreditCents ?? 0;
  const marker = `invoice:${invoiceId}`;

  await rawDb.$transaction(async (tx) => {
    // Taken before anything that points at the membership is written: a
    // billing event's foreign key takes a share lock on this row, and two
    // deliveries that each hold that and then ask for this lock would deadlock.
    await lockRow(tx, "CustomerMembership", membership.id, tenantId);

    await tx.customerMembership.update({
      where: { id: membership.id },
      data: {
        status: "ACTIVE",
        currentPeriodStart: start,
        currentPeriodEnd: end,
        nextBillingAt: end,
        // Paid up: nothing is owed, so no failures and no grace are outstanding.
        failedAttempts: 0,
        dunningState: null,
        pastDueSince: null,
      },
    });

    // One grant per invoice. The marker is the billing event's description,
    // which is also what the clinic's dunning panel shows.
    const already = await tx.membershipBillingEvent.findFirst({
      where: { customerMembershipId: membership.id, description: { contains: marker } },
      select: { id: true },
    });
    if (!already) {
      await tx.membershipBillingEvent.create({
        data: {
          tenantId: membership.tenantId,
          customerMembershipId: membership.id,
          type: "CHARGE",
          amountCents: paidCents,
          description: `${membership.membershipPlan?.name ?? "Membership"} — period paid (${marker})`,
          occurredAt: new Date(event.created * 1000),
        } as never,
      });
      if (credit > 0) {
        // The credit comes with the period that was paid for, not with signing
        // up: a client who never completes the first payment gets nothing.
        //
        // It lands in the client's account credit, which is the balance their
        // app shows and the one checkout can spend. The membership's own
        // creditBalanceCents keeps the running total this plan has granted, for
        // the clinic's billing history.
        await adjustAccountCredit(
          getTenantDb(tenantId),
          {
            customerProfileId: membership.customerProfileId,
            amountCents: credit,
            type: "MEMBERSHIP_GRANT",
            reason: `${membership.membershipPlan?.name ?? "Membership"} credit for this period`,
          },
          { tx, tenantId },
        );
        await tx.customerMembership.update({
          where: { id: membership.id },
          data: { creditBalanceCents: { increment: credit } },
        });
        await tx.membershipBillingEvent.create({
          data: {
            tenantId: membership.tenantId,
            customerMembershipId: membership.id,
            type: "CREDIT_GRANT",
            amountCents: credit,
            description: `Included credit for this period (${marker})`,
            occurredAt: new Date(event.created * 1000),
          } as never,
        });
      }
    }
  }, LOCKED_CLAIM);

  if (wasOff) {
    await recordActivity(getTenantDb(membership.tenantId), {
      type: "MEMBERSHIP_JOINED",
      customerProfileId: membership.customerProfileId,
      summary: `Membership active: ${membership.membershipPlan?.name ?? "plan"}`,
      amountCents: paidCents,
    });
    // After the membership is on, and unable to affect it: a notification
    // that fails must not have Stripe retry a payment already applied.
    await notifyMembershipActive(membership.id, paidCents, invoice.currency?.toUpperCase()).catch((err) =>
      console.error("[stripe-webhook] membership notice not sent:", err instanceof Error ? err.message : err),
    );
  }
}

/**
 * A membership payment Stripe could not take. Benefits continue for the grace
 * period (see lib/membership-status.ts) while Stripe retries the card; the
 * clock starts at the first failure and is not restarted by later ones.
 */
async function recordMembershipFailure(subscriptionId: string, invoice: Stripe.Invoice): Promise<void> {
  const membership = await rawDb.customerMembership.findFirst({
    where: { stripeSubscriptionId: subscriptionId },
    include: { membershipPlan: { select: { name: true } } },
  });
  if (!membership) return;
  // A membership that is over stays over, as in activateMembershipPeriod: a
  // final invoice failing after a cancellation used to bring it back as
  // PAST_DUE, and the cleanup then suspended a membership that had already
  // ended (docs/security/review-2026-12.md, F-3).
  if (membership.status === "CANCELLED" || membership.status === "EXPIRED") {
    console.info(`[stripe-webhook] failed invoice for ${subscriptionId} ignored: membership ${membership.id} is ${membership.status}`);
    return;
  }

  // Events arrive in any order. A failure for an invoice that has since been
  // paid — its retry went through, and invoice.paid got here first — is
  // history, not news: it must not put a paid-up member back in arrears
  // (docs/security/review-2026-12.md, W-4). The paid marker is the one
  // activateMembershipPeriod writes.
  if (invoice.id) {
    const paid = await rawDb.membershipBillingEvent.findFirst({
      where: { customerMembershipId: membership.id, type: "CHARGE", description: { contains: `invoice:${invoice.id}` } },
      select: { id: true },
    });
    if (paid) return;
  }

  const attempts = membership.failedAttempts + 1;
  await rawDb.customerMembership.update({
    where: { id: membership.id },
    data: {
      status: "PAST_DUE",
      failedAttempts: attempts,
      dunningState: `Payment failed ${attempts} time${attempts === 1 ? "" : "s"}`,
      pastDueSince: membership.pastDueSince ?? new Date(),
    },
  });
  await rawDb.membershipBillingEvent.create({
    data: {
      tenantId: membership.tenantId,
      customerMembershipId: membership.id,
      type: "FAILED_PAYMENT",
      amountCents: invoice.amount_due ?? 0,
      description: `${membership.membershipPlan?.name ?? "Membership"} — payment failed (attempt ${attempts})`,
      occurredAt: new Date(),
    } as never,
  });

  const updated = { status: "PAST_DUE", pastDueSince: membership.pastDueSince ?? new Date() };
  await notifyMembershipPaymentFailed(membership.id, graceEndsAt(updated)).catch((err) =>
    console.error("[stripe-webhook] membership failure notice not sent:", err instanceof Error ? err.message : err),
  );
}

export async function handleStripeEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    // --- the clinic's Stripe account -------------------------------------
    case "account.updated": {
      const account = event.data.object as Stripe.Account;
      const before = await rawDb.tenant.findFirst({ where: { stripeAccountId: account.id }, select: { stripeChargesEnabled: true } });
      // Stamped with the event's own time, so a late, older event can't undo a newer state.
      await syncClinicFromAccount(account, new Date(event.created * 1000));
      // The moment Stripe switches charges on is when Apple Pay can be set up
      // for this clinic: the domains have to be registered on the clinic's own account.
      if (account.charges_enabled && before && !before.stripeChargesEnabled) await registerDomainsQuietly(account.id);
      return;
    }
    case "account.application.deauthorized": {
      if (event.account) await disconnectClinicAccount(event.account);
      return;
    }

    // --- client payments --------------------------------------------------
    case "payment_intent.succeeded": {
      const intent = event.data.object as Stripe.PaymentIntent;
      const payment = await paymentFor(intent.id, event);
      if (!payment) return;
      // Shared with the hourly cleanup, which settles a paid order the same
      // way when this event never reaches us (lib/payment-settlement.ts).
      await settleSucceededPayment(payment, intent, "stripe-webhook");
      return;
    }
    case "payment_intent.payment_failed": {
      const intent = event.data.object as Stripe.PaymentIntent;
      const payment = await paymentFor(intent.id, event);
      if (!payment) return;
      const reason = intent.last_payment_error?.message ?? "The payment was declined.";
      await rawDb.payment.updateMany({ where: { id: payment.id }, data: { status: "FAILED", failureReason: reason } });
      // The client can try again: their basket is still open, and a new attempt
      // makes a new order.
      if (payment.orderId) await releaseFailedOrder(getTenantDb(payment.tenantId), payment.orderId, reason);
      return;
    }
    case "charge.refunded": {
      const charge = event.data.object as Stripe.Charge;
      const payment = await paymentFor(intentId(charge), event);
      if (!payment) return;
      const db = getTenantDb(payment.tenantId);
      const refundedCents = charge.amount_refunded ?? 0;
      const fully = refundedCents >= payment.amountCents;

      // The Refund rows themselves come from refund.created / refund.updated
      // below: this event no longer carries the list of refunds.
      if (payment.orderId) {
        await db.order.updateMany({
          where: { id: payment.orderId, status: { in: ["PAID", "PARTIALLY_REFUNDED", "DISPUTED"] } },
          data: { status: fully ? "REFUNDED" : "PARTIALLY_REFUNDED" },
        });
        // A full refund takes the items back: unused ones stop working, used
        // ones are flagged, not hidden. A partial one leaves them alone — it
        // used to void them all, so a €10 goodwill refund on five treatments
        // cancelled all five (docs/security/review-2026-12.md, W-3).
        if (fully) await voidItemsForOrder(payment.orderId);
        await notifyRefundProcessed(payment.orderId, refundedCents, fully);
      }
      return;
    }
    /**
     * Each refund, as Stripe has it: those made from the app and those the
     * clinic made in its own Stripe Dashboard alike. `charge.refund.updated`
     * is the same event under the name older API versions give it.
     */
    case "refund.created":
    case "refund.updated":
    case "charge.refund.updated": {
      const refund = event.data.object as Stripe.Refund;
      const pi = typeof refund.payment_intent === "string" ? refund.payment_intent : (refund.payment_intent?.id ?? null);
      const payment = await paymentFor(pi, event);
      if (!payment) return;
      await recordStripeRefund(payment, {
        id: refund.id,
        amount: refund.amount,
        status: refund.status,
        reason: refund.reason,
        metadata: refund.metadata,
      });
      return;
    }
    case "charge.dispute.created": {
      const dispute = event.data.object as Stripe.Dispute;
      const chargeId = typeof dispute.charge === "string" ? dispute.charge : dispute.charge?.id;
      // A dispute names the charge, not the intent; find the payment either way.
      const payment =
        (await paymentFor(typeof dispute.payment_intent === "string" ? dispute.payment_intent : (dispute.payment_intent?.id ?? null), event)) ??
        // The same account check applies to the charge-id fallback.
        (await paymentFor(chargeId, event));
      if (!payment) return;
      await rawDb.payment.updateMany({
        where: { id: payment.id },
        data: { status: "DISPUTED", disputedAt: new Date(event.created * 1000), failureReason: dispute.reason ?? "Disputed by the cardholder" },
      });
      if (payment.orderId) {
        await rawDb.order.updateMany({ where: { id: payment.orderId, status: { in: ["PAID", "PARTIALLY_REFUNDED"] } }, data: { status: "DISPUTED" } });
      }
      return;
    }

    // --- memberships ------------------------------------------------------
    /**
     * The only thing that turns a membership on. A client who confirmed a
     * payment in the browser, a renewal that went through months later, and a
     * card retry that finally succeeded all arrive here, and all mean the same
     * thing: this period is paid for.
     */
    case "invoice.paid": {
      const invoice = event.data.object as Stripe.Invoice;
      const subscriptionId = subscriptionIdOf(invoice);
      if (!subscriptionId) return;
      await activateMembershipPeriod(subscriptionId, invoice, event);
      return;
    }
    case "invoice.payment_failed": {
      const invoice = event.data.object as Stripe.Invoice;
      const subscriptionId = subscriptionIdOf(invoice);
      if (!subscriptionId) return;
      await recordMembershipFailure(subscriptionId, invoice);
      return;
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sent = event.data.object as Stripe.Subscription;
      const membership = await rawDb.customerMembership.findFirst({ where: { stripeSubscriptionId: sent.id } });
      if (!membership) return;

      // Stripe does not send events in order. A `past_due` update delivered
      // after invoice.paid had made the membership ACTIVE used to move a
      // member who had paid back to PAST_DUE, and the grace clock then
      // suspended them (docs/security/review-2026-12.md, W-4). So the state
      // applied is the subscription as Stripe has it now, not as this event
      // saw it: whichever event arrives last, the result is the same. The
      // event's own copy is used only when Stripe no longer has the
      // subscription, or there is no account to ask on.
      const account = event.account ?? (await rawDb.tenant.findUnique({ where: { id: membership.tenantId }, select: { stripeAccountId: true } }))?.stripeAccountId;
      const sub = (account ? await currentSubscription(account, sent.id) : null) ?? sent;

      // Stripe's own view of the subscription. "incomplete" is a first
      // invoice nobody has paid yet, which is exactly our PENDING — it must
      // never be read as an active membership.
      const status =
        sub.status === "active"
          ? "ACTIVE"
          : sub.status === "trialing"
            ? "TRIAL"
            : sub.status === "past_due"
              ? "PAST_DUE"
              : sub.status === "canceled"
                ? "CANCELLED"
                : sub.status === "unpaid"
                  ? "SUSPENDED"
                  : // The first payment was never completed and Stripe has
                    // given up on it. The client's slot has to come free, or
                    // they can never join anything again.
                    sub.status === "incomplete_expired"
                    ? "CANCELLED"
                    : sub.status === "incomplete"
                      ? membership.status === "PENDING"
                        ? "PENDING"
                        : membership.status
                      : membership.status;

      // Stripe keeps a paused subscription "active" and records the pause
      // separately, so our own status has to read both — a clinic that paused
      // the billing means the membership is paused, whatever the status says.
      const paused = Boolean(sub.pause_collection);

      await rawDb.customerMembership.update({
        where: { id: membership.id },
        data: {
          status: paused && status !== "CANCELLED" ? "PAUSED" : status,
          // Whether the client has asked to be let go at the end of what they
          // have paid for. Stripe is the one keeping that promise.
          cancelAtPeriodEnd: sub.cancel_at_period_end ?? false,
          ...(paused ? { pausedAt: membership.pausedAt ?? new Date(event.created * 1000) } : { pausedAt: null, resumesAt: null }),
          // A membership that is no longer behind has no grace left to count.
          ...(status === "ACTIVE" || status === "TRIAL" ? { pastDueSince: null, failedAttempts: 0, dunningState: null } : {}),
          ...(status === "PAST_DUE" && !membership.pastDueSince ? { pastDueSince: new Date(event.created * 1000) } : {}),
          ...(status === "CANCELLED" && !membership.cancelledAt ? { cancelledAt: new Date(event.created * 1000) } : {}),
        },
      });
      return;
    }
    default:
      return;
  }
}
