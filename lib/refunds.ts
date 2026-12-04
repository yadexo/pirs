import "server-only";
import type { TenantDb } from "@/lib/tenant-db";
import { rawDb } from "@/lib/db";
import { getPaymentProvider } from "@/lib/providers/payments";
import { findDirectRefund, refundDirectCharge, refundStateOf, stripeRefused, type RefundState } from "@/lib/stripe-payments";
import { LOCKED_CLAIM, lockRow } from "@/lib/row-lock";
import { voidItemsForOrder } from "@/lib/redeemable";
import { adjustAccountCredit } from "@/lib/account-credit";
import { notifyRefundProcessed } from "@/lib/client-notifications";
import { reportCaught } from "@/lib/observability";

/**
 * Refunding a client, in one place.
 *
 * The clinic took the money on its own Stripe account, so the refund happens
 * there too. Everything after the money — the order's status, the unused items
 * that stop working after a full refund, the client's notification — is
 * driven by Stripe's charge.refunded webhook, and each refund's own row is
 * kept in line with Stripe by refund.created / refund.updated
 * (recordStripeRefund), which is also what records a refund the clinic makes
 * in its own Stripe dashboard. Only when there is no webhook to wait for
 * (the mock provider, in local development) does this apply those itself.
 */

/**
 * Whether the platform gives back its cut when a clinic refunds a client.
 *
 * It does. The alternative is that a clinic refunding €100 is out of pocket by
 * the platform's fee on a sale it no longer has — the platform would be
 * keeping a commission on money that went back to the client. Stripe handles
 * the proportion for a partial refund.
 *
 * Changing this is a pricing decision, not a technical one, which is why it is
 * a named constant rather than a flag on a form.
 */
export const REFUND_RETURNS_PLATFORM_FEE = true;

/** Someone else's refund took the amount between the check and the claim. */
class RemainderTaken extends Error {
  constructor(readonly left: number) {
    super(`Only ${left} left to refund`);
    this.name = "RemainderTaken";
  }
}

export interface RefundResult {
  refundId: string;
  amountCents: number;
  status: "PENDING" | "SUCCEEDED" | "FAILED";
  /** True when this refund takes the payment to fully refunded. */
  fully: boolean;
}

export interface RefundInput {
  paymentId: string;
  /** Null or undefined means everything still refundable. */
  amountCents?: number | null;
  reason?: string | null;
  staffProfileId?: string | null;
}

/** What is left to give back on a payment, in cents. */
export function refundableRemainder(payment: { amountCents: number; refunds: { amountCents: number; status: string }[] }): number {
  const refunded = payment.refunds.filter((r) => r.status === "SUCCEEDED" || r.status === "PENDING").reduce((sum, r) => sum + r.amountCents, 0);
  return Math.max(0, payment.amountCents - refunded);
}

export async function refundPayment(db: TenantDb, input: RefundInput): Promise<{ error: string } | ({ ok: true } & RefundResult)> {
  const payment = await db.payment.findFirst({
    where: { id: input.paymentId },
    include: { order: { select: { id: true, currency: true } }, refunds: true },
  });
  if (!payment) return { error: "That payment no longer exists." };
  // A payment stays SUCCEEDED when refunded: what was given back lives on the
  // Refund rows, and the order is what changes status.
  if (payment.status !== "SUCCEEDED") return { error: "Only a payment that went through can be refunded." };

  const remaining = refundableRemainder(payment);
  if (remaining === 0) return { error: "This payment has already been refunded in full." };

  const amountCents = input.amountCents == null ? remaining : Math.round(input.amountCents);
  if (amountCents <= 0) return { error: "Enter an amount to refund." };
  if (amountCents > remaining) return { error: `That's more than the ${(remaining / 100).toFixed(2)} still refundable on this payment.` };

  const reason = input.reason?.trim() || "Refunded by the clinic";

  /**
   * The amount is claimed in our own records before a penny is asked of
   * Stripe, because the check above is a read and two clicks can both pass
   * it. A PENDING row counts against the remainder (see
   * refundableRemainder), so a second attempt arriving now is told there is
   * nothing left rather than refunding the same money twice.
   *
   * Serializable, so two attempts that read the same remainder at the same
   * instant cannot both write a claim; the loser is told to try again.
   */
  let claim: { id: string };
  try {
    claim = await db.$transaction(
      async (tx) => {
        const fresh = await tx.payment.findFirstOrThrow({ where: { id: payment.id }, include: { refunds: true } });
        const left = refundableRemainder(fresh);
        if (amountCents > left) throw new RemainderTaken(left);
        return tx.refund.create({
          data: {
            paymentId: payment.id,
            amountCents,
            reason,
            status: "PENDING",
            createdByStaffProfileId: input.staffProfileId ?? null,
          } as never,
          select: { id: true },
        });
      },
      { isolationLevel: "Serializable" },
    );
  } catch (err) {
    if (err instanceof RemainderTaken) {
      return {
        error:
          err.left === 0
            ? "This payment has already been refunded in full."
            : `That's more than the ${(err.left / 100).toFixed(2)} still refundable on this payment.`,
      };
    }
    // A serialization failure means another refund of this payment won the
    // race. Nothing was written, and nothing was sent to Stripe.
    await reportCaught(err, "refund:claim", { payment: payment.id });
    return { error: "Another refund for this payment is being processed. Try again in a moment." };
  }

  /**
   * The claim's own id is the idempotency key. A retried request carries the
   * same key and Stripe returns the one refund it already made instead of a
   * second; a genuinely separate refund of the same amount is a different
   * claim, so it is not collapsed into the first.
   */
  let result: { providerRefundId: string; status: RefundState };
  const fully = amountCents >= remaining;
  const viaStripe = payment.provider === "STRIPE" && payment.stripeAccountId && payment.providerPaymentId;
  /** Nothing was charged to a card, so the money goes back where it came from. */
  const viaCredit = payment.provider === "ACCOUNT_CREDIT";

  if (viaCredit) {
    if (!payment.order) {
      await db.refund.updateMany({ where: { id: claim.id }, data: { status: "FAILED" } });
      return { error: "That payment has no order to refund against." };
    }
    const owner = await db.order.findFirst({ where: { id: payment.order.id }, select: { customerProfileId: true } });
    if (!owner) {
      await db.refund.updateMany({ where: { id: claim.id }, data: { status: "FAILED" } });
      return { error: "That order no longer has a client to refund." };
    }
    try {
      await adjustAccountCredit(db, {
        customerProfileId: owner.customerProfileId,
        amountCents,
        type: "REFUND",
        reason,
        relatedOrderId: payment.order.id,
      });
    } catch (err) {
      await reportCaught(err, "refund:credit", { payment: payment.id, refund: claim.id });
      await db.refund.updateMany({ where: { id: claim.id }, data: { status: "FAILED" } });
      return { error: "We couldn't return that credit. Please try again." };
    }
    // Our own ledger is the record; there is no provider to name.
    result = { providerRefundId: `credit-${claim.id}`, status: "SUCCEEDED" };
  } else if (viaStripe) {
    try {
      result = await refundDirectCharge({
        stripeAccountId: payment.stripeAccountId!,
        paymentIntentId: payment.providerPaymentId!,
        amountCents,
        reason,
        // The platform's cut goes back with the client's money.
        hasApplicationFee: REFUND_RETURNS_PLATFORM_FEE && payment.applicationFeeCents > 0,
        idempotencyKey: `refund-${claim.id}`,
        refundId: claim.id,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Stripe refused the refund.";
      const where = { payment: payment.id, refund: claim.id, account: payment.stripeAccountId };
      await reportCaught(err, "refund:stripe", where);
      const refused = async () => {
        // The money never moved, so the claim must not keep holding the
        // remainder — otherwise a Stripe error would make the rest of the
        // payment permanently unrefundable.
        await db.refund.updateMany({ where: { id: claim.id }, data: { status: "FAILED" } });
        return { error: `Stripe couldn't refund this payment: ${message}` };
      };
      if (stripeRefused(err)) return refused();

      // A timeout or a dropped connection: Stripe may have made the refund
      // and its answer been lost. Marking the claim FAILED here once freed
      // the amount, the clinic pressed again, and the new claim's new key
      // made Stripe refund the money a second time
      // (docs/security/review-2026-12.md, M-4). So ask Stripe what it has.
      let found: Awaited<ReturnType<typeof findDirectRefund>>;
      try {
        found = await findDirectRefund({ stripeAccountId: payment.stripeAccountId!, paymentIntentId: payment.providerPaymentId!, refundId: claim.id });
      } catch (checkErr) {
        // Unknown either way. The claim stays PENDING and keeps holding the
        // amount, so it cannot be refunded twice; the refund webhook or the
        // hourly cleanup (settleUnclearRefunds) settles it from Stripe.
        await reportCaught(checkErr, "refund:check", where);
        return { ok: true, refundId: claim.id, amountCents, status: "PENDING", fully };
      }
      if (!found) return refused();
      result = found;
    }
  } else {
    const provider = getPaymentProvider();
    result = await provider.refund({ providerPaymentId: payment.providerPaymentId ?? "", amountCents, reason });
  }

  // Stripe's refund.* webhook can arrive before Stripe's answer does here,
  // and it may already have settled the row (recordStripeRefund). Only a
  // claim still PENDING takes this answer, so a refund the webhook marked
  // succeeded is never put back to pending.
  const written = await db.refund.updateMany({
    where: { id: claim.id, status: "PENDING" },
    data: { status: result.status, providerRefundId: result.providerRefundId },
  });
  const status = written.count
    ? result.status
    : ((await db.refund.findFirst({ where: { id: claim.id }, select: { status: true } }))?.status ?? result.status);

  if (status === "SUCCEEDED") {
    // Stripe's webhook owns what happens to the order, so that a refund made
    // in the clinic's own Stripe dashboard behaves identically. Without a
    // webhook there is nothing coming, so do it here instead.
    if (!viaStripe && payment.orderId) {
      await db.order.updateMany({
        where: { id: payment.orderId, status: { in: ["PAID", "PARTIALLY_REFUNDED", "DISPUTED"] } },
        data: { status: fully ? "REFUNDED" : "PARTIALLY_REFUNDED" },
      });
      // Only a full refund takes the items back. A partial one is often a
      // goodwill gesture, and it used to void every unused item on the order
      // (docs/security/review-2026-12.md, W-3); the clinic voids any it means to.
      if (fully) await voidItemsForOrder(payment.orderId);
      await notifyRefundProcessed(payment.orderId, amountCents, fully);
    }
  }

  return { ok: true, refundId: claim.id, amountCents, status, fully };
}

/** The refund Stripe tells us about in a refund.* event — only what we use of it. */
export interface StripeRefundEvent {
  id: string;
  amount: number;
  status: string | null;
  reason?: string | null;
  metadata?: Record<string, string> | null;
}

/**
 * How far along a refund is, by Stripe's own order: a pending refund can
 * succeed or fail, and a succeeded one can still fail later (the bank sends
 * it back). Nothing goes the other way.
 */
const REFUND_STAGE: Record<RefundState, number> = { PENDING: 0, SUCCEEDED: 1, FAILED: 2 };

export type RecordedRefund = "created" | "updated" | "unchanged";

/**
 * Brings our record of one Stripe refund into line with Stripe, from a
 * refund.created or refund.updated event.
 *
 * The refund is matched to its row by Stripe's id, then by the row id we sent
 * as `metadata.refundId` (every refund made from the app carries one, and the
 * row is written before Stripe is asked, so a webhook that beats Stripe's
 * answer back still finds it). Only a refund matching neither — one the
 * clinic made in its own Stripe Dashboard — gets a new row. Those used to be
 * read from `charge.refunded`, whose refund list Stripe stopped sending in
 * 2022, and one racing Stripe's answer was counted twice
 * (docs/security/review-2026-12.md, W-2).
 *
 * The payment's row is locked first, so two events about one new refund,
 * delivered at the same instant, write one row between them. Events arrive
 * in any order, so a status only moves forward (REFUND_STAGE). The exception
 * is a row we marked FAILED ourselves because Stripe had no such refund when
 * asked: Stripe has it after all, so Stripe's word wins, and it is reported,
 * because the amount it held may have been refunded again since.
 */
export async function recordStripeRefund(payment: { id: string; tenantId: string }, refund: StripeRefundEvent): Promise<RecordedRefund> {
  const theirs = refundStateOf(refund.status);
  const ourRowId = refund.metadata?.refundId;

  const outcome = await rawDb.$transaction(async (tx) => {
    await lockRow(tx, "Payment", payment.id, payment.tenantId);
    const scope = { tenantId: payment.tenantId, paymentId: payment.id };
    const row =
      (await tx.refund.findFirst({ where: { ...scope, providerRefundId: refund.id } })) ??
      (ourRowId
        ? await tx.refund.findFirst({ where: { ...scope, id: ourRowId, OR: [{ providerRefundId: null }, { providerRefundId: refund.id }] } })
        : null);

    if (!row) {
      await tx.refund.create({
        data: {
          ...scope,
          amountCents: refund.amount,
          reason: refund.metadata?.reason ?? refund.reason ?? "Refunded in Stripe",
          status: theirs,
          providerRefundId: refund.id,
        },
      });
      return { result: "created" as const, revived: false };
    }

    const ours = row.status as RefundState;
    const guessedFailed = ours === "FAILED" && !row.providerRefundId;
    const moves = guessedFailed || REFUND_STAGE[theirs] > REFUND_STAGE[ours];
    if (!moves && row.providerRefundId === refund.id) return { result: "unchanged" as const, revived: false };
    await tx.refund.update({
      where: { id: row.id },
      data: { providerRefundId: refund.id, ...(moves ? { status: theirs } : {}) },
    });
    return { result: "updated" as const, revived: guessedFailed && theirs !== "FAILED" };
  }, LOCKED_CLAIM);

  if (outcome.revived) {
    await reportCaught("A refund we had marked failed exists at Stripe; recorded from Stripe", "stripe-webhook:refund-revived", {
      payment: payment.id,
      refund: ourRowId ?? null,
      providerRefund: refund.id,
    });
  }
  return outcome.result;
}

/** How long a Stripe refund may stay PENDING before the cleanup asks Stripe about it. */
const UNCLEAR_REFUND_MS = 60 * 60 * 1000;

/**
 * Settles card refunds still PENDING an hour on, from what Stripe has.
 *
 * Mostly these are refunds whose answer never reached us (see refundPayment),
 * or bank refunds Stripe is still processing. A refund Stripe has is settled
 * from it; one Stripe never made is marked FAILED, which frees the amount.
 * Those Stripe is still processing are left as they are and looked at again
 * later — each row checked moves to the back of the queue, so a group of
 * slow ones cannot take every place in a run. Part of the hourly cleanup.
 */
export async function settleUnclearRefunds(now = new Date(), batch = 100): Promise<{ settled: number; failed: number }> {
  const unclear = await rawDb.refund.findMany({
    where: {
      status: "PENDING",
      createdAt: { lt: new Date(now.getTime() - UNCLEAR_REFUND_MS) },
      payment: { provider: "STRIPE", providerPaymentId: { not: null }, stripeAccountId: { not: null } },
    },
    select: { id: true, tenantId: true, providerRefundId: true, payment: { select: { id: true, providerPaymentId: true, stripeAccountId: true } } },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: batch,
  });
  let settled = 0;
  let failed = 0;
  for (const row of unclear) {
    const where = { refund: row.id, payment: row.payment.id, account: row.payment.stripeAccountId! };
    let found: Awaited<ReturnType<typeof findDirectRefund>>;
    try {
      found = await findDirectRefund({
        stripeAccountId: row.payment.stripeAccountId!,
        paymentIntentId: row.payment.providerPaymentId!,
        refundId: row.id,
        providerRefundId: row.providerRefundId,
      });
    } catch (err) {
      await reportCaught(err, "cron:cleanup:refund-check", where);
      continue;
    }
    if (!found && row.providerRefundId) {
      // Stripe told us about this refund once and no longer lists it. Not
      // something to guess at: it keeps holding the amount, and is reported.
      await reportCaught("A refund Stripe once confirmed is no longer listed there", "cron:cleanup:refund-missing", where);
      await rawDb.refund.updateMany({ where: { id: row.id, tenantId: row.tenantId }, data: { updatedAt: now } });
      continue;
    }
    // Never made: the amount is refundable again. Otherwise settled from
    // Stripe, or, while Stripe is still processing it, only marked as checked.
    const status = found ? found.status : "FAILED";
    const changed = await rawDb.refund.updateMany({
      where: { id: row.id, tenantId: row.tenantId, status: "PENDING" },
      data: { status, providerRefundId: found?.providerRefundId ?? row.providerRefundId, updatedAt: now },
    });
    if (changed.count && status === "SUCCEEDED") settled++;
    if (changed.count && status === "FAILED") failed++;
  }
  return { settled, failed };
}
