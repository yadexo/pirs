import "server-only";
import { rawDb } from "@/lib/db";
import type { TenantDb } from "@/lib/tenant-db";
import { adjustLoyaltyPoints } from "@/lib/loyalty";
import { adjustAccountCredit } from "@/lib/account-credit";
import { recordActivity } from "@/lib/activity";
import { notifyOrderConfirmation } from "@/lib/client-notifications";
import { LOCKED_CLAIM } from "@/lib/row-lock";

/**
 * What happens to an order once its payment settles.
 *
 * With real card payments the browser is no longer in charge: the client can
 * close the tab, and bank methods finish minutes later. So the webhook calls
 * these, and so does the mock provider, which settles immediately.
 *
 * Both are idempotent. Stripe retries events and can deliver the same one
 * twice; the status change is a conditional update, and everything after it
 * only runs for the caller that actually made the change — so points are never
 * awarded twice and stock is never released twice.
 *
 * Both are also all-or-nothing. The claim and every write it guards commit
 * in one transaction, so a failure anywhere rolls the claim back with
 * everything else and the next caller — Stripe's retry, the hourly cleanup —
 * does the whole thing. They used to commit the claim first and write the
 * rest one statement at a time: a failure after the claim left an order PAID
 * with no points and its basket still open for the client to pay for again,
 * or FAILED with the client's credit kept, and no retry could finish either
 * (docs/security/review-2026-12.md, M-1 and M-2). Notifications and the
 * activity feed are sent only after the commit, and can never undo it.
 *
 * The clinic is read through the caller's scoped client first, so an order id
 * from another clinic is "not found" here exactly as it was before; every
 * statement inside the transaction then names that clinic itself.
 */

/** The clinic an order belongs to, if the caller's clinic can see it. */
async function tenantOf(db: TenantDb, orderId: string): Promise<string | null> {
  return (await db.order.findFirst({ where: { id: orderId }, select: { tenantId: true } }))?.tenantId ?? null;
}

/**
 * Product lines in a fixed order. Two settlements holding the same products
 * then lock their rows in the same order, and cannot deadlock on each other.
 */
function productLines<T extends { itemType: string; productId: string | null }>(items: T[]): (T & { productId: string })[] {
  return items
    .filter((item): item is T & { productId: string } => item.itemType === "PRODUCT" && !!item.productId)
    .sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
}

/** Marks a pending order paid. Returns false when it was already settled. */
export async function completePaidOrder(db: TenantDb, orderId: string): Promise<{ completed: boolean; pointsEarned: number }> {
  const tenantId = await tenantOf(db, orderId);
  if (!tenantId) return { completed: false, pointsEarned: 0 };

  const settled = await rawDb.$transaction(async (tx) => {
    const claimed = await tx.order.updateMany({
      where: { id: orderId, tenantId, status: "PENDING" },
      data: { status: "PAID", paidAt: new Date() },
    });
    if (claimed.count === 0) return null;

    const order = await tx.order.findFirstOrThrow({ where: { id: orderId, tenantId }, include: { items: true } });

    // Stock was taken when the order was placed; record the movements now the sale stands.
    for (const item of productLines(order.items)) {
      await tx.inventoryTransaction.create({
        data: { tenantId, productId: item.productId, type: "SALE", quantityChange: -item.quantity, reason: `Order ${order.orderNumber}` },
      });
    }

    const programme = await tx.loyaltyProgramme.findFirst({ where: { tenantId } });
    let pointsEarned = 0;
    if (programme?.active) {
      pointsEarned = Math.floor(order.totalCents * programme.pointsPerCents);
      if (pointsEarned > 0) {
        await adjustLoyaltyPoints(
          db,
          {
            customerProfileId: order.customerProfileId,
            points: pointsEarned,
            type: "EARNED",
            reason: "Earned from purchase",
            relatedOrderId: order.id,
            expiresAt: programme.pointsExpiryDays ? new Date(Date.now() + programme.pointsExpiryDays * 86_400_000) : null,
          },
          { tx, tenantId },
        );
      }
    }

    // A discount counts as used once the money is in, not when it was applied
    // to a basket that might never have been paid for. Guarded by the order id
    // so settling the same order twice records one use, which is what the
    // "once per client" limit counts.
    if (order.promotionId && order.discountCents > 0) {
      const already = await tx.promotionRedemption.findFirst({ where: { tenantId, promotionId: order.promotionId, orderId: order.id } });
      if (!already) {
        await tx.promotionRedemption.create({
          data: {
            tenantId,
            promotionId: order.promotionId,
            customerProfileId: order.customerProfileId,
            orderId: order.id,
            discountAppliedCents: order.discountCents,
          },
        });
      }
    }

    // A booking paid by deposit is confirmed by the payment.
    await tx.appointment.updateMany({ where: { tenantId, orderId: order.id, status: "REQUESTED" }, data: { status: "CONFIRMED" } });

    await tx.basket.updateMany({ where: { tenantId, customerProfileId: order.customerProfileId, status: "OPEN" }, data: { status: "CONVERTED" } });

    return { order, pointsEarned };
  }, LOCKED_CLAIM);

  if (!settled) return { completed: false, pointsEarned: 0 };
  const { order, pointsEarned } = settled;

  await recordActivity(db, {
    type: "PURCHASE",
    customerProfileId: order.customerProfileId,
    summary: `Paid for order ${order.orderNumber}`,
    amountCents: order.totalCents,
  });

  // Every order gets a receipt, however it was paid for — including the two
  // paths (credit alone, the mock provider) that settle here directly rather
  // than through the webhook, which previously got none at all.
  await notifyOrderConfirmation(order.id).catch((err) => console.error("[order-completion] receipt not sent:", err instanceof Error ? err.message : err));

  return { completed: true, pointsEarned };
}

/**
 * Gives back everything a pending order was holding: redeemed points, the
 * account credit applied to it, and the stock it took. The basket is left
 * OPEN so the client can try again.
 *
 * Exactly once: the conditional PENDING→FAILED claim means only one caller —
 * the client abandoning, the failed-payment webhook, or the hourly cleanup —
 * gets past it, however many arrive. Credit was once left out of this, and a
 * client who paid part with credit and then had a card declined lost it
 * (docs/security/review-2026-11-pass2.md, P-7).
 */
export async function releaseFailedOrder(db: TenantDb, orderId: string, reason: string): Promise<boolean> {
  const tenantId = await tenantOf(db, orderId);
  if (!tenantId) return false;

  return rawDb.$transaction(async (tx) => {
    const claimed = await tx.order.updateMany({ where: { id: orderId, tenantId, status: "PENDING" }, data: { status: "FAILED" } });
    if (claimed.count === 0) return false;

    const order = await tx.order.findFirstOrThrow({ where: { id: orderId, tenantId }, include: { items: true } });

    for (const item of productLines(order.items)) {
      await tx.product.updateMany({ where: { id: item.productId, tenantId }, data: { inventoryQuantity: { increment: item.quantity } } });
    }
    if (order.loyaltyPointsRedeemed > 0) {
      await adjustLoyaltyPoints(
        db,
        {
          customerProfileId: order.customerProfileId,
          points: order.loyaltyPointsRedeemed,
          type: "REFUNDED",
          reason: `Order ${order.orderNumber} did not complete: ${reason}`,
          relatedOrderId: order.id,
        },
        { tx, tenantId },
      );
    }
    // A limited offer's use, taken when the order was made, is given back.
    await tx.promotionRedemption.deleteMany({ where: { tenantId, orderId: order.id } });
    if (order.creditAppliedCents > 0) {
      await adjustAccountCredit(
        db,
        {
          customerProfileId: order.customerProfileId,
          amountCents: order.creditAppliedCents,
          type: "REFUND",
          reason: `Order ${order.orderNumber} did not complete: ${reason}`,
          relatedOrderId: order.id,
        },
        { tx, tenantId },
      );
    }
    // An appointment held by this payment is not confirmed; it goes away.
    await tx.appointment.updateMany({
      where: { tenantId, orderId: order.id, status: "REQUESTED" },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancellationReason: "Payment was not completed" },
    });
    // An order paid in full by credit carries a SUCCEEDED credit payment from
    // the moment it is placed. The credit has just come back above, so that
    // row must stop looking refundable — otherwise the clinic could give the
    // same credit back a second time from the order's refund button.
    await tx.payment.updateMany({
      where: { tenantId, orderId: order.id, provider: "ACCOUNT_CREDIT", status: "SUCCEEDED" },
      data: { status: "CANCELLED", failureReason: `Released: ${reason}` },
    });
    return true;
  }, LOCKED_CLAIM);
}
