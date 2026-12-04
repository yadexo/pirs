/**
 * A refund whose answer from Stripe was lost is settled from what Stripe
 * has, never by guessing, so the clinic cannot refund the same money twice.
 *
 * docs/security/review-2026-12.md, M-4: any error from Stripe marked the
 * claim FAILED and freed its amount. After a timeout the refund may well
 * have been made; the clinic pressed again, the new claim carried a new
 * idempotency key, and Stripe refunded a second time.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";
import { ENROLLED } from "../helpers/enrolled";

const authMock = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => authMock);
vi.mock("@/client-auth", () => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));

const stripe = vi.hoisted(() => ({ refund: vi.fn(), find: vi.fn() }));
vi.mock("@/lib/stripe-payments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe-payments")>();
  return {
    ...actual,
    refundDirectCharge: (params: unknown) => stripe.refund(params),
    findDirectRefund: (params: unknown) => stripe.find(params),
  };
});

const { refundOrderAction, refundableForOrderAction } = await import("@/lib/actions/refund-order");
const { settleUnclearRefunds } = await import("@/lib/refunds");
const { stripeRefused } = await import("@/lib/stripe-payments");
const { CRON_JOBS } = await import("@/lib/cron/jobs");

/** What the Stripe SDK throws when the request timed out or the connection dropped. */
const timeout = () => Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });

describe("a refund whose outcome is unclear", () => {
  const stamp = Date.now();
  const ACCOUNT = `acct_unclear_${stamp}`;
  let clinic: string;
  let clientProfileId: string;
  let staffUserId: string;
  let staffProfileId: string;

  const remainder = async (orderId: string) => {
    const res = await refundableForOrderAction(clinic, orderId);
    if (!("order" in res) || !res.order) throw new Error(JSON.stringify(res));
    return res.order.remainderCents;
  };
  const rows = (orderId: string) => rawDb.refund.findMany({ where: { payment: { orderId } }, orderBy: { createdAt: "asc" } });

  async function paidOrder(totalCents: number) {
    const order = await rawDb.order.create({
      data: {
        tenantId: clinic,
        customerProfileId: clientProfileId,
        orderNumber: `UNC-${stamp}-${Math.random().toString(36).slice(2, 7)}`,
        status: "PAID",
        subtotalCents: totalCents,
        totalCents,
        currency: "EUR",
        paidAt: new Date(),
      },
      select: { id: true },
    });
    await rawDb.payment.create({
      data: {
        tenantId: clinic,
        orderId: order.id,
        provider: "STRIPE",
        providerPaymentId: `pi_unc_${stamp}_${Math.random().toString(36).slice(2, 7)}`,
        stripeAccountId: ACCOUNT,
        amountCents: totalCents,
        currency: "EUR",
        status: "SUCCEEDED",
      } as never,
    });
    return order;
  }

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    process.env.STRIPE_SECRET_KEY = "sk_test_unclear";
    clinic = (await rawDb.tenant.create({ data: { slug: `unc-${stamp}`, name: "Unclear Clinic" } })).id;
    await rawDb.tenantBranding.create({ data: { tenantId: clinic, businessName: "Unclear Clinic", currency: "EUR" } });
    const cu = await rawDb.user.create({ data: { tenantId: clinic, email: `uc-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER" } });
    clientProfileId = (await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: cu.id, firstName: "Cara", lastName: "Client" } })).id;
    const su = await rawDb.user.create({ data: { tenantId: clinic, email: `us-${stamp}@x.com`, passwordHash: "x", role: "TENANT_ADMIN", twoFactor: ENROLLED } });
    staffUserId = su.id;
    staffProfileId = (await rawDb.staffProfile.create({ data: { tenantId: clinic, userId: su.id, firstName: "Sam", lastName: "Staff" } })).id;
  });

  afterAll(async () => {
    delete process.env.STRIPE_SECRET_KEY;
    await deleteTenantCompletely(clinic);
  });

  beforeEach(async () => {
    // Earlier tests' pending refunds must not be picked up by this one's cleanup.
    await rawDb.refund.updateMany({ where: { tenantId: clinic, status: "PENDING" }, data: { status: "FAILED" } });
    stripe.refund.mockReset().mockImplementation(async () => ({ providerRefundId: `re_${Math.random().toString(36).slice(2, 9)}`, status: "SUCCEEDED" }));
    stripe.find.mockReset().mockResolvedValue(null);
    authMock.auth.mockResolvedValue({
      user: { id: staffUserId, email: `us-${stamp}@x.com`, name: "S", role: "TENANT_ADMIN", tenantId: clinic, tenantSlug: null, staffProfileId, customerProfileId: null, permissions: "ALL" },
    });
  });

  it("tells Stripe which of our refunds each one is", async () => {
    const order = await paidOrder(3_000);
    expect(await refundOrderAction(clinic, { orderId: order.id })).toMatchObject({ ok: true });
    const [row] = await rows(order.id);
    expect(stripe.refund.mock.calls[0]![0]).toMatchObject({ refundId: row!.id, idempotencyKey: `refund-${row!.id}` });
  });

  it("after a timeout, settles from the refund Stripe did make, and a second press refunds nothing", async () => {
    const order = await paidOrder(5_000);
    stripe.refund.mockRejectedValueOnce(timeout());
    stripe.find.mockImplementation(async (p: { refundId: string }) => ({ providerRefundId: `re_made_${p.refundId}`, status: "SUCCEEDED" }));

    expect(await refundOrderAction(clinic, { orderId: order.id })).toMatchObject({ ok: true, amountCents: 5_000, pending: false });
    const [row] = await rows(order.id);
    expect(row).toMatchObject({ status: "SUCCEEDED", providerRefundId: `re_made_${row!.id}` });
    expect(stripe.find.mock.calls[0]![0]).toMatchObject({ stripeAccountId: ACCOUNT, refundId: row!.id });

    expect(await refundOrderAction(clinic, { orderId: order.id })).toMatchObject({ error: expect.stringContaining("already been refunded") });
    expect(stripe.refund).toHaveBeenCalledTimes(1);
  });

  it("after a timeout, frees the amount when Stripe has no such refund", async () => {
    const order = await paidOrder(5_000);
    stripe.refund.mockRejectedValueOnce(timeout());

    expect(await refundOrderAction(clinic, { orderId: order.id, amount: "20" })).toMatchObject({ error: expect.stringContaining("Stripe couldn't refund") });
    expect((await rows(order.id))[0]!.status).toBe("FAILED");
    expect(await remainder(order.id)).toBe(5_000);
  });

  it("keeps the amount held when Stripe can't even be asked, and the cleanup settles it later", async () => {
    const order = await paidOrder(4_000);
    stripe.refund.mockRejectedValueOnce(timeout());
    stripe.find.mockRejectedValueOnce(timeout());

    // The clinic is told it is being confirmed, not that it failed.
    expect(await refundOrderAction(clinic, { orderId: order.id })).toMatchObject({ ok: true, pending: true });
    const [row] = await rows(order.id);
    expect(row!.status).toBe("PENDING");
    expect(await remainder(order.id)).toBe(0);
    expect(await refundOrderAction(clinic, { orderId: order.id })).toMatchObject({ error: expect.stringContaining("already been refunded") });
    expect(stripe.refund).toHaveBeenCalledTimes(1);

    // An hour on, the hourly cleanup asks Stripe, which did make it.
    await rawDb.refund.update({ where: { id: row!.id }, data: { createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) } });
    stripe.find.mockResolvedValue({ providerRefundId: "re_late", status: "SUCCEEDED" });
    const result = await CRON_JOBS.cleanup!();
    expect(result).toMatchObject({ refundsSettled: 1 });
    expect(await rawDb.refund.findUniqueOrThrow({ where: { id: row!.id } })).toMatchObject({ status: "SUCCEEDED", providerRefundId: "re_late" });
  });

  it("the cleanup frees a pending refund Stripe never made, and leaves one Stripe is still processing", async () => {
    const never = await paidOrder(2_000);
    const slow = await paidOrder(3_000);
    stripe.refund.mockRejectedValue(timeout());
    stripe.find.mockRejectedValue(timeout());
    await refundOrderAction(clinic, { orderId: never.id });
    await refundOrderAction(clinic, { orderId: slow.id });
    const [neverRow] = await rows(never.id);
    const [slowRow] = await rows(slow.id);

    stripe.find.mockReset().mockImplementation(async (p: { refundId: string }) => (p.refundId === slowRow!.id ? { providerRefundId: "re_slow", status: "PENDING" } : null));
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
    expect(await settleUnclearRefunds(later)).toEqual({ settled: 0, failed: 1 });

    expect((await rawDb.refund.findUniqueOrThrow({ where: { id: neverRow!.id } })).status).toBe("FAILED");
    expect(await remainder(never.id)).toBe(2_000);
    const slowAfter = await rawDb.refund.findUniqueOrThrow({ where: { id: slowRow!.id } });
    expect(slowAfter).toMatchObject({ status: "PENDING", providerRefundId: "re_slow" });
    expect(await remainder(slow.id)).toBe(0);
  });

  it("counts only Stripe's own refusals as refusals", () => {
    expect(stripeRefused(Object.assign(new Error("x"), { type: "StripeInvalidRequestError", statusCode: 400 }))).toBe(true);
    expect(stripeRefused(Object.assign(new Error("x"), { type: "StripeCardError", statusCode: 402 }))).toBe(true);
    expect(stripeRefused(Object.assign(new Error("x"), { type: "StripePermissionError", statusCode: 403 }))).toBe(true);
    expect(stripeRefused(Object.assign(new Error("x"), { type: "StripeConnectionError" }))).toBe(false);
    expect(stripeRefused(Object.assign(new Error("x"), { type: "StripeAPIError", statusCode: 500 }))).toBe(false);
    expect(stripeRefused(Object.assign(new Error("x"), { type: "StripeRateLimitError", statusCode: 429 }))).toBe(false);
    expect(stripeRefused(Object.assign(new Error("x"), { type: "StripeIdempotencyError", statusCode: 409 }))).toBe(false);
    expect(stripeRefused(new Error("socket hang up"))).toBe(false);
  });
});
