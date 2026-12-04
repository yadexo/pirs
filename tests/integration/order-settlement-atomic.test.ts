/**
 * Settling an order is all-or-nothing, so a failure partway is retried whole.
 *
 * docs/security/review-2026-12.md:
 * - M-1: completePaidOrder claimed PENDING→PAID, then wrote points, the
 *   offer's use, the appointment and the basket one statement at a time. A
 *   failure after the claim made the webhook answer 500; Stripe's retry found
 *   the order already PAID and skipped the rest for good — points never
 *   given, and the basket left OPEN for the client to pay for again.
 * - M-2 (1): releaseFailedOrder had the same shape, so a failure after its
 *   PENDING→FAILED claim kept the client's credit and stock for good.
 *
 * Each test makes one write inside the settlement throw once, then lets
 * Stripe's retry through, and checks that nothing was half-applied in
 * between and everything was applied exactly once after.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type Stripe from "stripe";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

const clientAuthMock = vi.hoisted(() => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));
const stripeMock = vi.hoisted(() => ({ create: vi.fn(), refund: vi.fn(), cancel: vi.fn() }));
/** The next write of this kind throws once, as a dropped connection would. */
const failOnce = vi.hoisted(() => ({ earnedPoints: false, creditRefund: false }));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/client-auth", () => clientAuthMock);
vi.mock("@/lib/stripe-payments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe-payments")>();
  return {
    ...actual,
    createDirectCharge: (p: unknown) => stripeMock.create(p),
    refundDirectCharge: (p: unknown) => stripeMock.refund(p),
    cancelDirectCharge: (p: unknown) => stripeMock.cancel(p),
  };
});
vi.mock("@/lib/loyalty", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/loyalty")>();
  return {
    ...actual,
    adjustLoyaltyPoints: (...args: Parameters<typeof actual.adjustLoyaltyPoints>) => {
      if (failOnce.earnedPoints && args[1].type === "EARNED") {
        failOnce.earnedPoints = false;
        return Promise.reject(new Error("injected: connection dropped while awarding points"));
      }
      return actual.adjustLoyaltyPoints(...args);
    },
  };
});
vi.mock("@/lib/account-credit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account-credit")>();
  return {
    ...actual,
    adjustAccountCredit: (...args: Parameters<typeof actual.adjustAccountCredit>) => {
      if (failOnce.creditRefund && args[1].type === "REFUND") {
        failOnce.creditRefund = false;
        return Promise.reject(new Error("injected: connection dropped while returning credit"));
      }
      return actual.adjustAccountCredit(...args);
    },
  };
});

const clientApp = await import("@/lib/actions/client-app");
const { handleStripeEvent } = await import("@/lib/stripe-webhook");

describe("order settlement is all-or-nothing", () => {
  const stamp = Date.now();
  const SLUG = `settle-${stamp}`;
  const ACCOUNT = `acct_settle_${stamp}`;
  let clinic: string;
  let profileId: string;
  let productId: string;

  const profile = () => rawDb.customerProfile.findUniqueOrThrow({ where: { id: profileId } });
  const stock = async () => (await rawDb.product.findUniqueOrThrow({ where: { id: productId } })).inventoryQuantity;
  const order = (id: string) => rawDb.order.findUniqueOrThrow({ where: { id } });
  const openBaskets = () => rawDb.basket.count({ where: { customerProfileId: profileId, status: "OPEN" } });

  const event = (type: string, intentId: string, extra: Record<string, unknown> = {}) =>
    ({ id: `evt_${type}_${intentId}_${Math.random()}`, type, created: Math.floor(Date.now() / 1000), account: ACCOUNT, data: { object: { id: intentId, ...extra } } }) as unknown as Stripe.Event;

  /** A real checkout of one €100 product, €30 of it from credit, waiting for the card. */
  async function pendingOrder() {
    await rawDb.customerProfile.update({ where: { id: profileId }, data: { accountCreditBalanceCents: 3_000 } });
    expect(await clientApp.clientAddToCartAction(SLUG, "product", productId, 1)).toMatchObject({ ok: true });
    const res = await clientApp.clientCheckoutAction(SLUG, null, { useCredit: true });
    if (!("orderNumber" in res) || !("payment" in res)) throw new Error(`expected a pending card payment: ${JSON.stringify(res)}`);
    const placed = await rawDb.order.findFirstOrThrow({ where: { orderNumber: res.orderNumber } });
    const payment = await rawDb.payment.findFirstOrThrow({ where: { orderId: placed.id } });
    return { order: placed, payment };
  }

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    process.env.STRIPE_SECRET_KEY = "sk_test_settle";
    clinic = (await rawDb.tenant.create({ data: { slug: SLUG, name: "Settle Clinic", stripeAccountId: ACCOUNT, stripeStatus: "ACTIVE", stripeChargesEnabled: true, stripeDetailsSubmitted: true } })).id;
    await rawDb.tenantBranding.create({ data: { tenantId: clinic, businessName: "Settle Clinic", currency: "EUR" } });
    await rawDb.tenantSettings.create({ data: { tenantId: clinic, vatRateBasisPoints: 0 } });
    // One point per euro paid by card.
    await rawDb.loyaltyProgramme.create({ data: { tenantId: clinic, active: true, pointsPerCents: 0.01 } });
    const user = await rawDb.user.create({ data: { tenantId: clinic, email: `settle-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER" } });
    profileId = (await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: user.id, firstName: "Sam", lastName: "Client" } })).id;
    const category = await rawDb.productCategory.create({ data: { tenantId: clinic, name: "Care" } });
    productId = (await rawDb.product.create({ data: { tenantId: clinic, categoryId: category.id, name: "Balm", priceCents: 10_000, sku: `SETTLE-${stamp}`, inventoryQuantity: 50 } })).id;
    clientAuthMock.clientAuth.mockResolvedValue({
      user: { id: user.id, email: user.email, name: "Sam", role: "CUSTOMER", tenantId: clinic, tenantSlug: SLUG, staffProfileId: null, customerProfileId: profileId, permissions: [] },
    });
  });

  afterAll(async () => {
    delete process.env.STRIPE_SECRET_KEY;
    await rawDb.processedStripeEvent.deleteMany({ where: { accountId: ACCOUNT } });
    await deleteTenantCompletely(clinic);
  });

  beforeEach(async () => {
    // A test that stopped partway must not leave its basket for the next one.
    await rawDb.basket.updateMany({ where: { customerProfileId: profileId, status: "OPEN" }, data: { status: "ABANDONED" } });
    failOnce.earnedPoints = false;
    failOnce.creditRefund = false;
    stripeMock.create.mockReset().mockImplementation(async () => ({
      paymentIntentId: `pi_settle_${Math.random().toString(36).slice(2, 10)}`,
      clientSecret: "pi_secret",
      applicationFeeCents: 0,
      publishableKey: "pk_test",
      stripeAccountId: ACCOUNT,
    }));
    stripeMock.refund.mockReset().mockResolvedValue({ providerRefundId: "re_x", status: "SUCCEEDED" });
    stripeMock.cancel.mockReset().mockResolvedValue("cancelled");
  });

  it("a payment whose completion fails partway is completed in full by Stripe's retry (M-1)", async () => {
    const { order: placed, payment } = await pendingOrder();
    const pointsBefore = (await profile()).loyaltyPointsBalance;
    const succeeded = () => event("payment_intent.succeeded", payment.providerPaymentId!, { amount_received: payment.amountCents, payment_method_types: ["card"] });

    failOnce.earnedPoints = true;
    await expect(handleStripeEvent(succeeded())).rejects.toThrow(/injected/);

    // Nothing half-done: the order is still waiting, so a retry can finish it.
    expect((await order(placed.id)).status).toBe("PENDING");
    expect(await openBaskets()).toBe(1);
    expect(await rawDb.inventoryTransaction.count({ where: { productId, reason: `Order ${placed.orderNumber}` } })).toBe(0);
    expect((await profile()).loyaltyPointsBalance).toBe(pointsBefore);

    // Stripe retries, as it does after a 500.
    await handleStripeEvent(succeeded());
    expect((await order(placed.id)).status).toBe("PAID");
    expect(await openBaskets()).toBe(0);
    expect(await rawDb.inventoryTransaction.count({ where: { productId, reason: `Order ${placed.orderNumber}` } })).toBe(1);
    // €70 by card at one point per euro, awarded once.
    expect((await profile()).loyaltyPointsBalance).toBe(pointsBefore + 70);
    expect(await rawDb.loyaltyTransaction.count({ where: { relatedOrderId: placed.id, type: "EARNED" } })).toBe(1);

    // And a third delivery changes nothing.
    await handleStripeEvent(succeeded());
    expect((await profile()).loyaltyPointsBalance).toBe(pointsBefore + 70);
  });

  it("a declined payment whose release fails partway is released in full by Stripe's retry (M-2)", async () => {
    const stockBefore = await stock();
    const { order: placed, payment } = await pendingOrder();
    expect(await stock()).toBe(stockBefore - 1);
    expect((await profile()).accountCreditBalanceCents).toBe(0);
    const declined = () => event("payment_intent.payment_failed", payment.providerPaymentId!, { last_payment_error: { message: "Declined" } });

    failOnce.creditRefund = true;
    await expect(handleStripeEvent(declined())).rejects.toThrow(/injected/);

    // Still PENDING with everything held, so the retry can release it all.
    expect((await order(placed.id)).status).toBe("PENDING");
    expect(await stock()).toBe(stockBefore - 1);
    expect((await profile()).accountCreditBalanceCents).toBe(0);

    await handleStripeEvent(declined());
    expect((await order(placed.id)).status).toBe("FAILED");
    expect(await stock()).toBe(stockBefore);
    expect((await profile()).accountCreditBalanceCents).toBe(3_000);
    expect(await rawDb.accountCreditTransaction.count({ where: { relatedOrderId: placed.id, type: "REFUND" } })).toBe(1);

    await handleStripeEvent(declined());
    expect(await stock()).toBe(stockBefore);
    expect((await profile()).accountCreditBalanceCents).toBe(3_000);
  });
});
