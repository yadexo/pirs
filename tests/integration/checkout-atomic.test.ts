/**
 * A checkout makes its order and every reservation together, and a failure
 * after that is released one way only.
 *
 * docs/security/review-2026-12.md, M-2 part 2: checkout created the order,
 * then took the offer, points, credit and stock one at a time, and undid
 * them with its own release() if a later step failed — then set FAILED with
 * no condition on the order's status. If release() itself failed partway,
 * the order stayed PENDING with some reservations already returned, and the
 * hourly cleanup later returned all of them again.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

const clientAuthMock = vi.hoisted(() => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));
const stripeMock = vi.hoisted(() => ({ create: vi.fn(), refund: vi.fn(), cancel: vi.fn() }));
const failOnce = vi.hoisted(() => ({ creditSpend: null as null | "crash" | "spent", completion: false }));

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
vi.mock("@/lib/account-credit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account-credit")>();
  return {
    ...actual,
    adjustAccountCredit: (...args: Parameters<typeof actual.adjustAccountCredit>) => {
      const mode = failOnce.creditSpend;
      if (mode && args[1].type === "REDEEMED") {
        failOnce.creditSpend = null;
        return Promise.reject(mode === "spent" ? new actual.InsufficientCreditError() : new Error("injected: connection dropped while spending credit"));
      }
      return actual.adjustAccountCredit(...args);
    },
  };
});
vi.mock("@/lib/order-completion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/order-completion")>();
  return {
    ...actual,
    completePaidOrder: (...args: Parameters<typeof actual.completePaidOrder>) => {
      if (failOnce.completion) {
        failOnce.completion = false;
        return Promise.reject(new Error("injected: completion failed"));
      }
      return actual.completePaidOrder(...args);
    },
  };
});

const clientApp = await import("@/lib/actions/client-app");
const { CRON_JOBS } = await import("@/lib/cron/jobs");

describe("checkout is all-or-nothing, with one way to undo it", () => {
  const stamp = Date.now();
  const SLUG = `checkout-atomic-${stamp}`;
  const ACCOUNT = `acct_ca_${stamp}`;
  let clinic: string;
  let profileId: string;
  let productId: string;

  const credit = async () => (await rawDb.customerProfile.findUniqueOrThrow({ where: { id: profileId } })).accountCreditBalanceCents;
  const stock = async () => (await rawDb.product.findUniqueOrThrow({ where: { id: productId } })).inventoryQuantity;
  const orders = () => rawDb.order.count({ where: { customerProfileId: profileId } });
  const creditMoves = () => rawDb.accountCreditTransaction.count({ where: { customerProfileId: profileId } });

  async function cart(quantity = 1) {
    expect(await clientApp.clientAddToCartAction(SLUG, "product", productId, quantity)).toMatchObject({ ok: true });
  }

  /** Runs the hourly cleanup as if the order had been waiting for two hours. */
  async function cleanupLater(orderId: string) {
    await rawDb.order.update({ where: { id: orderId }, data: { placedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) } });
    await CRON_JOBS.cleanup!();
    await CRON_JOBS.cleanup!();
  }

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    clinic = (await rawDb.tenant.create({ data: { slug: SLUG, name: "Atomic Clinic", stripeAccountId: ACCOUNT, stripeStatus: "ACTIVE", stripeChargesEnabled: true, stripeDetailsSubmitted: true } })).id;
    await rawDb.tenantBranding.create({ data: { tenantId: clinic, businessName: "Atomic Clinic", currency: "EUR" } });
    await rawDb.tenantSettings.create({ data: { tenantId: clinic, vatRateBasisPoints: 0 } });
    const user = await rawDb.user.create({ data: { tenantId: clinic, email: `ca-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER" } });
    profileId = (await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: user.id, firstName: "Ada", lastName: "Client" } })).id;
    const category = await rawDb.productCategory.create({ data: { tenantId: clinic, name: "Care" } });
    productId = (await rawDb.product.create({ data: { tenantId: clinic, categoryId: category.id, name: "Serum", priceCents: 10_000, sku: `CA-${stamp}`, inventoryQuantity: 50 } })).id;
    clientAuthMock.clientAuth.mockResolvedValue({
      user: { id: user.id, email: user.email, name: "Ada", role: "CUSTOMER", tenantId: clinic, tenantSlug: SLUG, staffProfileId: null, customerProfileId: profileId, permissions: [] },
    });
  });

  afterAll(async () => {
    delete process.env.STRIPE_SECRET_KEY;
    await deleteTenantCompletely(clinic);
  });

  beforeEach(async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_checkout_atomic";
    await rawDb.basket.updateMany({ where: { customerProfileId: profileId, status: "OPEN" }, data: { status: "ABANDONED" } });
    await rawDb.customerProfile.update({ where: { id: profileId }, data: { accountCreditBalanceCents: 3_000 } });
    failOnce.creditSpend = null;
    failOnce.completion = false;
    stripeMock.create.mockReset().mockImplementation(async () => ({
      paymentIntentId: `pi_ca_${Math.random().toString(36).slice(2, 10)}`,
      clientSecret: "pi_secret",
      applicationFeeCents: 0,
      publishableKey: "pk_test",
      stripeAccountId: ACCOUNT,
    }));
    stripeMock.refund.mockReset().mockResolvedValue({ providerRefundId: "re_x", status: "SUCCEEDED" });
    stripeMock.cancel.mockReset().mockResolvedValue("cancelled");
  });

  it("a crash partway through the reservations leaves no order and nothing held", async () => {
    const [ordersBefore, stockBefore, movesBefore] = [await orders(), await stock(), await creditMoves()];
    await cart();
    failOnce.creditSpend = "crash";
    await expect(clientApp.clientCheckoutAction(SLUG, null, { useCredit: true })).rejects.toThrow(/injected/);

    expect(await orders()).toBe(ordersBefore);
    expect(await stock()).toBe(stockBefore);
    expect(await credit()).toBe(3_000);
    expect(await creditMoves()).toBe(movesBefore);
  });

  it("credit spent elsewhere in the meantime refuses the checkout cleanly", async () => {
    const [ordersBefore, stockBefore] = [await orders(), await stock()];
    await cart();
    failOnce.creditSpend = "spent";
    const res = await clientApp.clientCheckoutAction(SLUG, null, { useCredit: true });
    expect(res).toHaveProperty("error");
    expect(await orders()).toBe(ordersBefore);
    expect(await stock()).toBe(stockBefore);
    expect(await credit()).toBe(3_000);
  });

  it("a payment that cannot start is released once, and the cleanup gives nothing back again", async () => {
    const stockBefore = await stock();
    await cart();
    stripeMock.create.mockRejectedValue(new Error("Stripe is down"));
    const res = await clientApp.clientCheckoutAction(SLUG, null, { useCredit: true });
    expect(res).toHaveProperty("error");

    const placed = await rawDb.order.findFirstOrThrow({ where: { customerProfileId: profileId }, orderBy: { placedAt: "desc" } });
    expect(placed.status).toBe("FAILED");
    expect(await stock()).toBe(stockBefore);
    expect(await credit()).toBe(3_000);

    await cleanupLater(placed.id);
    expect(await stock()).toBe(stockBefore);
    expect(await credit()).toBe(3_000);
    expect(await rawDb.accountCreditTransaction.count({ where: { relatedOrderId: placed.id, type: "REFUND" } })).toBe(1);
  });

  it("an order paid in full by credit whose completion fails is released by the cleanup, and its payment can no longer be refunded", async () => {
    const stockBefore = await stock();
    await rawDb.customerProfile.update({ where: { id: profileId }, data: { accountCreditBalanceCents: 10_000 } });
    await cart();
    failOnce.completion = true;
    await expect(clientApp.clientCheckoutAction(SLUG, null, { useCredit: true })).rejects.toThrow(/injected/);

    const placed = await rawDb.order.findFirstOrThrow({ where: { customerProfileId: profileId }, orderBy: { placedAt: "desc" } });
    expect(placed.status).toBe("PENDING");
    expect(await credit()).toBe(0);

    await cleanupLater(placed.id);
    expect((await rawDb.order.findUniqueOrThrow({ where: { id: placed.id } })).status).toBe("FAILED");
    expect(await credit()).toBe(10_000);
    expect(await stock()).toBe(stockBefore);
    // The credit came back through the release, so the payment row must not
    // offer the clinic a second way to give it back.
    const payment = await rawDb.payment.findFirstOrThrow({ where: { orderId: placed.id } });
    expect(payment).toMatchObject({ provider: "ACCOUNT_CREDIT", status: "CANCELLED" });
  });

  it("an ordinary checkout still works: card order pending with everything reserved", async () => {
    const stockBefore = await stock();
    await cart(2);
    const res = await clientApp.clientCheckoutAction(SLUG, null, { useCredit: true });
    expect(res).toMatchObject({ ok: true, paid: false, totalCents: 17_000 });
    expect(await stock()).toBe(stockBefore - 2);
    expect(await credit()).toBe(0);
  });
});
