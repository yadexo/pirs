/**
 * A paid order whose webhook never arrived is completed by the hourly
 * cleanup, and no group of waiting orders can keep the cleanup from the rest.
 *
 * docs/security/review-2026-12.md, W-1: the cleanup asked Stripe about each
 * order still pending after an hour and, when Stripe said "succeeded", left
 * it for a webhook that might never come. It also took 200 rows in no order,
 * so 200 such orders would be picked up on every run and nothing newer ever
 * looked at.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type Stripe from "stripe";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

const clientAuthMock = vi.hoisted(() => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));
const stripeMock = vi.hoisted(() => ({ create: vi.fn(), refund: vi.fn(), cancel: vi.fn(), retrieve: vi.fn() }));
const reported = vi.hoisted(() => ({ calls: [] as { where: string; context?: Record<string, unknown> }[] }));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/client-auth", () => clientAuthMock);
vi.mock("@/lib/stripe-payments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe-payments")>();
  return {
    ...actual,
    createDirectCharge: (p: unknown) => stripeMock.create(p),
    refundDirectCharge: (p: unknown) => stripeMock.refund(p),
    cancelDirectCharge: (p: unknown) => stripeMock.cancel(p),
    retrieveDirectCharge: (p: unknown) => stripeMock.retrieve(p),
  };
});
vi.mock("@/lib/observability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/observability")>();
  return {
    ...actual,
    reportCaught: (error: unknown, where: string, context?: Record<string, unknown>) => {
      reported.calls.push({ where, context });
      return Promise.resolve();
    },
  };
});

const clientApp = await import("@/lib/actions/client-app");
const { handleStripeEvent } = await import("@/lib/stripe-webhook");
const { CRON_JOBS } = await import("@/lib/cron/jobs");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("the cleanup settles paid orders whose webhook was lost", () => {
  const stamp = Date.now();
  const SLUG = `lost-${stamp}`;
  const ACCOUNT = `acct_lost_${stamp}`;
  let clinic: string;
  let profileId: string;
  let productId: string;

  const orderOf = (id: string) => rawDb.order.findUniqueOrThrow({ where: { id } });
  const age = (id: string, ms: number) => rawDb.order.update({ where: { id }, data: { placedAt: new Date(Date.now() - ms) } });
  const reportsAt = (where: string) => reported.calls.filter((c) => c.where === where);

  /** A real checkout of one €100 product, waiting for the card. */
  async function pendingOrder() {
    expect(await clientApp.clientAddToCartAction(SLUG, "product", productId, 1)).toMatchObject({ ok: true });
    const res = await clientApp.clientCheckoutAction(SLUG, null);
    if (!("orderNumber" in res) || !("payment" in res)) throw new Error(`expected a pending card payment: ${JSON.stringify(res)}`);
    const order = await rawDb.order.findFirstOrThrow({ where: { orderNumber: res.orderNumber } });
    const payment = await rawDb.payment.findFirstOrThrow({ where: { orderId: order.id } });
    return { order, payment };
  }

  /** Stripe has this intent as paid in full. */
  function paidAtStripe(intentId: string, amount: number) {
    stripeMock.cancel.mockImplementation(async (p: { paymentIntentId: string }) => (p.paymentIntentId === intentId ? "succeeded" : "cancelled"));
    stripeMock.retrieve.mockImplementation(async (p: { paymentIntentId: string }) => ({
      id: p.paymentIntentId,
      status: "succeeded",
      amount,
      amount_received: amount,
      payment_method_types: ["card"],
    }));
  }

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    process.env.STRIPE_SECRET_KEY = "sk_test_lost";
    clinic = (await rawDb.tenant.create({ data: { slug: SLUG, name: "Lost Clinic", stripeAccountId: ACCOUNT, stripeStatus: "ACTIVE", stripeChargesEnabled: true, stripeDetailsSubmitted: true } })).id;
    await rawDb.tenantBranding.create({ data: { tenantId: clinic, businessName: "Lost Clinic", currency: "EUR" } });
    await rawDb.tenantSettings.create({ data: { tenantId: clinic, vatRateBasisPoints: 0 } });
    const user = await rawDb.user.create({ data: { tenantId: clinic, email: `lost-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER" } });
    profileId = (await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: user.id, firstName: "Lou", lastName: "Client" } })).id;
    const category = await rawDb.productCategory.create({ data: { tenantId: clinic, name: "Care" } });
    productId = (await rawDb.product.create({ data: { tenantId: clinic, categoryId: category.id, name: "Toner", priceCents: 10_000, sku: `LOST-${stamp}`, inventoryQuantity: 50 } })).id;
    clientAuthMock.clientAuth.mockResolvedValue({
      user: { id: user.id, email: user.email, name: "Lou", role: "CUSTOMER", tenantId: clinic, tenantSlug: SLUG, staffProfileId: null, customerProfileId: profileId, permissions: [] },
    });
  });

  afterAll(async () => {
    delete process.env.STRIPE_SECRET_KEY;
    await deleteTenantCompletely(clinic);
  });

  beforeEach(async () => {
    reported.calls = [];
    // Each test sees only its own pending orders.
    await rawDb.order.updateMany({ where: { tenantId: clinic, status: "PENDING" }, data: { status: "CANCELLED" } });
    await rawDb.basket.updateMany({ where: { customerProfileId: profileId, status: "OPEN" }, data: { status: "ABANDONED" } });
    stripeMock.create.mockReset().mockImplementation(async () => ({
      paymentIntentId: `pi_lost_${Math.random().toString(36).slice(2, 10)}`,
      clientSecret: "pi_secret",
      applicationFeeCents: 0,
      publishableKey: "pk_test",
      stripeAccountId: ACCOUNT,
    }));
    stripeMock.refund.mockReset().mockResolvedValue({ providerRefundId: "re_x", status: "SUCCEEDED" });
    stripeMock.cancel.mockReset().mockResolvedValue("cancelled");
    stripeMock.retrieve.mockReset();
  });

  it("completes a paid order the webhook never told us about, reports it, and a late webhook changes nothing", async () => {
    const { order, payment } = await pendingOrder();
    await age(order.id, 2 * HOUR);
    paidAtStripe(payment.providerPaymentId!, payment.amountCents);

    await CRON_JOBS.cleanup!();

    expect((await orderOf(order.id)).status).toBe("PAID");
    expect((await rawDb.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("SUCCEEDED");
    expect(await rawDb.redeemableItem.count({ where: { orderId: order.id } })).toBe(1);
    expect(await rawDb.basket.count({ where: { customerProfileId: profileId, status: "OPEN" } })).toBe(0);
    expect(reportsAt("cron:cleanup:lost-webhook")).toHaveLength(1);
    expect(reportsAt("cron:cleanup:lost-webhook")[0]!.context).toMatchObject({ order: order.id, outcome: "completed" });

    // The webhook turns up after all, twice: still one item, nothing refunded.
    const succeeded = () =>
      ({
        id: `evt_late_${Math.random()}`,
        type: "payment_intent.succeeded",
        created: Math.floor(Date.now() / 1000),
        account: ACCOUNT,
        data: { object: { id: payment.providerPaymentId, amount_received: payment.amountCents, payment_method_types: ["card"] } },
      }) as unknown as Stripe.Event;
    await handleStripeEvent(succeeded());
    await handleStripeEvent(succeeded());
    expect((await orderOf(order.id)).status).toBe("PAID");
    expect(await rawDb.redeemableItem.count({ where: { orderId: order.id } })).toBe(1);
    expect(stripeMock.refund).not.toHaveBeenCalled();

    // And a later cleanup no longer sees it.
    stripeMock.cancel.mockClear();
    await CRON_JOBS.cleanup!();
    expect(stripeMock.cancel).not.toHaveBeenCalled();
  });

  it("leaves a paid order pending, and does not report it every hour, when less was collected than was due", async () => {
    const { order, payment } = await pendingOrder();
    await age(order.id, 2 * HOUR);
    paidAtStripe(payment.providerPaymentId!, payment.amountCents);
    stripeMock.retrieve.mockResolvedValue({ id: payment.providerPaymentId, status: "succeeded", amount: payment.amountCents, amount_received: 4_000, payment_method_types: ["card"] });

    await CRON_JOBS.cleanup!();
    expect((await orderOf(order.id)).status).toBe("PENDING");
    expect(reportsAt("cron:cleanup:short-payment")).toHaveLength(1);

    await CRON_JOBS.cleanup!();
    expect(reportsAt("cron:cleanup:short-payment")).toHaveLength(1);
    expect((await orderOf(order.id)).status).toBe("PENDING");
  });

  it("does not let orders past the cut-off fill the run: a newer abandoned order is still released", async () => {
    // 200 orders a week and more old, each still waiting on a payment Stripe
    // says is processing — exactly as many as one run used to take.
    const stuck = Array.from({ length: 200 }, (_, i) => ({
      id: `lost_stuck_${stamp}_${i}`,
      tenantId: clinic,
      customerProfileId: profileId,
      orderNumber: `LOST-${stamp}-${i}`,
      status: "PENDING" as const,
      subtotalCents: 1_000,
      totalCents: 1_000,
      currency: "EUR",
      placedAt: new Date(Date.now() - 8 * DAY - i * 1000),
    }));
    await rawDb.order.createMany({ data: stuck as never });
    await rawDb.payment.createMany({
      data: stuck.map((o, i) => ({ tenantId: clinic, orderId: o.id, provider: "STRIPE", providerPaymentId: `pi_stuck_${stamp}_${i}`, stripeAccountId: ACCOUNT, amountCents: 1_000, status: "REQUIRES_ACTION" })) as never,
    });
    stripeMock.cancel.mockImplementation(async (p: { paymentIntentId: string }) => (p.paymentIntentId.startsWith("pi_stuck_") ? "processing" : "cancelled"));

    const { order } = await pendingOrder();
    await age(order.id, 2 * HOUR);

    await CRON_JOBS.cleanup!();

    expect((await orderOf(order.id)).status).toBe("FAILED");
    // Past the cut-off, Stripe is not asked about them at all.
    expect(stripeMock.cancel.mock.calls.some((c) => (c[0] as { paymentIntentId: string }).paymentIntentId.startsWith("pi_stuck_"))).toBe(false);
  });

  it("reports an order once as it crosses the cut-off still pending", async () => {
    const { order } = await pendingOrder();
    stripeMock.cancel.mockResolvedValue("processing");

    await age(order.id, 7 * DAY - 30 * 60 * 1000);
    await CRON_JOBS.cleanup!();
    expect(reportsAt("cron:cleanup:gave-up")).toHaveLength(0);

    await age(order.id, 7 * DAY + 30 * 60 * 1000);
    await CRON_JOBS.cleanup!();
    expect(reportsAt("cron:cleanup:gave-up").map((c) => c.context?.order)).toEqual([order.id]);

    await age(order.id, 7 * DAY + 90 * 60 * 1000);
    await CRON_JOBS.cleanup!();
    expect(reportsAt("cron:cleanup:gave-up")).toHaveLength(1);
  });
});
