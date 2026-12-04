/**
 * Each refund is recorded from Stripe's own refund events, once, and only a
 * full refund takes the client's items back.
 *
 * docs/security/review-2026-12.md:
 * - W-2: Dashboard refunds were read from `charge.refunded`'s refund list,
 *   which Stripe no longer sends, so they left no record; and a webhook that
 *   beat Stripe's answer back created a second row for the same refund.
 * - W-3: any refund, however small, voided every unused item on the order.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type Stripe from "stripe";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";
import { ENROLLED } from "../helpers/enrolled";

const authMock = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => authMock);
vi.mock("@/client-auth", () => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));

const stripe = vi.hoisted(() => ({ refund: vi.fn() }));
vi.mock("@/lib/stripe-payments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe-payments")>();
  return { ...actual, refundDirectCharge: (params: unknown) => stripe.refund(params) };
});
const reported = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/observability")>();
  return {
    ...actual,
    reportCaught: (...args: Parameters<typeof actual.reportCaught>) => {
      reported(args[1]);
      return actual.reportCaught(...args);
    },
  };
});

const { refundOrderAction, refundableForOrderAction } = await import("@/lib/actions/refund-order");
const { handleStripeEvent } = await import("@/lib/stripe-webhook");

describe("refunds recorded from Stripe's refund events", () => {
  const stamp = Date.now();
  const ACCOUNT = `acct_rfw_${stamp}`;
  let clinic: string;
  let clientProfileId: string;
  let staffUserId: string;
  let staffProfileId: string;
  let seq = 0;

  const remainder = async (orderId: string) => {
    const res = await refundableForOrderAction(clinic, orderId);
    if (!("order" in res) || !res.order) throw new Error(JSON.stringify(res));
    return res.order.remainderCents;
  };
  const rows = (paymentId: string) => rawDb.refund.findMany({ where: { paymentId }, orderBy: { createdAt: "asc" } });

  async function paidOrder(totalCents: number, provider: "STRIPE" | "ACCOUNT_CREDIT" = "STRIPE") {
    const order = await rawDb.order.create({
      data: {
        tenantId: clinic,
        customerProfileId: clientProfileId,
        orderNumber: `RFW-${stamp}-${++seq}`,
        status: "PAID",
        subtotalCents: totalCents,
        totalCents,
        currency: "EUR",
        paidAt: new Date(),
      },
      select: { id: true },
    });
    const payment = await rawDb.payment.create({
      data: {
        tenantId: clinic,
        orderId: order.id,
        provider,
        ...(provider === "STRIPE" ? { providerPaymentId: `pi_rfw_${stamp}_${seq}`, stripeAccountId: ACCOUNT } : {}),
        amountCents: totalCents,
        currency: "EUR",
        status: "SUCCEEDED",
      } as never,
    });
    return { orderId: order.id, payment };
  }

  async function items(orderId: string, count: number) {
    for (let i = 0; i < count; i++) {
      await rawDb.redeemableItem.create({
        data: {
          tenantId: clinic,
          customerProfileId: clientProfileId,
          orderId,
          unitIndex: i,
          itemType: "SERVICE",
          name: "Facial",
          token: `tok_rfw_${stamp}_${seq}_${i}`,
          code: `RFW${seq}${i}`,
          status: "AVAILABLE",
        } as never,
      });
    }
  }
  const itemStatuses = async (orderId: string) => (await rawDb.redeemableItem.findMany({ where: { orderId }, select: { status: true } })).map((i) => i.status);

  let evt = 0;
  const refundEvent = (
    type: "refund.created" | "refund.updated",
    pi: string,
    refund: { id: string; amount: number; status: string; metadata?: Record<string, string> },
    account = ACCOUNT,
  ) =>
    ({
      id: `evt_rfw_${stamp}_${++evt}`,
      type,
      created: Math.floor(Date.now() / 1000),
      account,
      data: { object: { object: "refund", payment_intent: pi, metadata: {}, reason: null, ...refund } },
    }) as unknown as Stripe.Event;
  const chargeRefunded = (pi: string, amountRefunded: number) =>
    ({
      id: `evt_rfw_${stamp}_${++evt}`,
      type: "charge.refunded",
      created: Math.floor(Date.now() / 1000),
      account: ACCOUNT,
      data: { object: { id: `ch_rfw_${evt}`, payment_intent: pi, amount_refunded: amountRefunded } },
    }) as unknown as Stripe.Event;

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    process.env.STRIPE_SECRET_KEY = "sk_test_rfw";
    clinic = (await rawDb.tenant.create({ data: { slug: `rfw-${stamp}`, name: "Refund Events Clinic" } })).id;
    await rawDb.tenantBranding.create({ data: { tenantId: clinic, businessName: "Refund Events Clinic", currency: "EUR" } });
    const cu = await rawDb.user.create({ data: { tenantId: clinic, email: `rc-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER" } });
    clientProfileId = (await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: cu.id, firstName: "Cara", lastName: "Client" } })).id;
    const su = await rawDb.user.create({ data: { tenantId: clinic, email: `rs-${stamp}@x.com`, passwordHash: "x", role: "TENANT_ADMIN", twoFactor: ENROLLED } });
    staffUserId = su.id;
    staffProfileId = (await rawDb.staffProfile.create({ data: { tenantId: clinic, userId: su.id, firstName: "Sam", lastName: "Staff" } })).id;
  });

  afterAll(async () => {
    delete process.env.STRIPE_SECRET_KEY;
    await deleteTenantCompletely(clinic);
  });

  beforeEach(() => {
    stripe.refund.mockReset();
    reported.mockReset();
    authMock.auth.mockResolvedValue({
      user: { id: staffUserId, email: `rs-${stamp}@x.com`, name: "S", role: "TENANT_ADMIN", tenantId: clinic, tenantSlug: null, staffProfileId, customerProfileId: null, permissions: "ALL" },
    });
  });

  it("a refund event that beats Stripe's answer back settles the app's own row, and is not counted twice", async () => {
    const { orderId, payment } = await paidOrder(6_000);
    // Stripe's webhook reaches us while the refund request is still waiting
    // for its answer — and that answer still says pending.
    stripe.refund.mockImplementation(async (p: { refundId: string; amountCents: number }) => {
      await handleStripeEvent(refundEvent("refund.created", payment.providerPaymentId!, { id: "re_fast", amount: p.amountCents, status: "succeeded", metadata: { refundId: p.refundId } }));
      return { providerRefundId: "re_fast", status: "PENDING" };
    });

    expect(await refundOrderAction(clinic, { orderId, amount: "20" })).toMatchObject({ ok: true, amountCents: 2_000 });
    const all = await rows(payment.id);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: "SUCCEEDED", providerRefundId: "re_fast", amountCents: 2_000 });
    expect(await remainder(orderId)).toBe(4_000);

    // Redelivered later, it still matches the same row.
    await handleStripeEvent(refundEvent("refund.updated", payment.providerPaymentId!, { id: "re_fast", amount: 2_000, status: "succeeded", metadata: { refundId: all[0]!.id } }));
    expect(await rows(payment.id)).toHaveLength(1);
  });

  it("records each refund made in the Stripe Dashboard, and only ever moves its status forward", async () => {
    const { orderId, payment } = await paidOrder(10_000);
    const pi = payment.providerPaymentId!;

    // Two partial refunds; events arrive out of order.
    await handleStripeEvent(refundEvent("refund.updated", pi, { id: "re_dash_a", amount: 1_500, status: "succeeded" }));
    await handleStripeEvent(refundEvent("refund.created", pi, { id: "re_dash_a", amount: 1_500, status: "pending" }));
    await handleStripeEvent(refundEvent("refund.created", pi, { id: "re_dash_b", amount: 2_500, status: "pending" }));

    const [a, b] = await rows(payment.id);
    expect(a).toMatchObject({ providerRefundId: "re_dash_a", amountCents: 1_500, status: "SUCCEEDED", reason: "Refunded in Stripe" });
    expect(b).toMatchObject({ providerRefundId: "re_dash_b", amountCents: 2_500, status: "PENDING" });
    expect(await remainder(orderId)).toBe(6_000);

    // The bank sends the pending one back: its amount is refundable again.
    await handleStripeEvent(refundEvent("refund.updated", pi, { id: "re_dash_b", amount: 2_500, status: "failed" }));
    expect((await rawDb.refund.findFirstOrThrow({ where: { providerRefundId: "re_dash_b" } })).status).toBe("FAILED");
    expect(await remainder(orderId)).toBe(8_500);
    expect(await rows(payment.id)).toHaveLength(2);
  });

  it("writes one row when several events about one new refund arrive at once", async () => {
    const { payment } = await paidOrder(5_000);
    const pi = payment.providerPaymentId!;
    // Built before any is sent, so they reach the database together.
    const burst = Array.from({ length: 10 }, (_, i) =>
      refundEvent(i % 2 ? "refund.updated" : "refund.created", pi, { id: "re_burst", amount: 5_000, status: i % 2 ? "succeeded" : "pending" }),
    );
    const results = await Promise.allSettled(burst.map((e) => handleStripeEvent(e)));
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    const all = await rows(payment.id);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ providerRefundId: "re_burst", status: "SUCCEEDED" });
  });

  it("takes Stripe's word over a refund we had marked failed for not finding it, and reports it", async () => {
    const { payment } = await paidOrder(3_000);
    const ours = await rawDb.refund.create({ data: { tenantId: clinic, paymentId: payment.id, amountCents: 3_000, status: "FAILED" } });

    await handleStripeEvent(refundEvent("refund.updated", payment.providerPaymentId!, { id: "re_found_late", amount: 3_000, status: "succeeded", metadata: { refundId: ours.id } }));
    expect(await rawDb.refund.findUniqueOrThrow({ where: { id: ours.id } })).toMatchObject({ status: "SUCCEEDED", providerRefundId: "re_found_late" });
    expect(await rows(payment.id)).toHaveLength(1);
    expect(reported).toHaveBeenCalledWith("stripe-webhook:refund-revived");
  });

  it("ignores a refund event from a different connected account", async () => {
    const { payment } = await paidOrder(3_000);
    await handleStripeEvent(refundEvent("refund.created", payment.providerPaymentId!, { id: "re_elsewhere", amount: 3_000, status: "succeeded" }, `acct_other_${stamp}`));
    expect(await rows(payment.id)).toHaveLength(0);
  });

  it("a partial card refund leaves the client's items alone; the full refund takes them back", async () => {
    const { orderId, payment } = await paidOrder(20_000);
    await items(orderId, 5);

    await handleStripeEvent(chargeRefunded(payment.providerPaymentId!, 1_000));
    expect(await rawDb.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ status: "PARTIALLY_REFUNDED" });
    expect(await itemStatuses(orderId)).toEqual(Array(5).fill("AVAILABLE"));

    await handleStripeEvent(chargeRefunded(payment.providerPaymentId!, 20_000));
    expect(await rawDb.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ status: "REFUNDED" });
    expect(await itemStatuses(orderId)).toEqual(Array(5).fill("VOIDED"));
  });

  it("the same holds for an order paid in credit, refunded from the app", async () => {
    const { orderId } = await paidOrder(8_000, "ACCOUNT_CREDIT");
    await items(orderId, 3);

    expect(await refundOrderAction(clinic, { orderId, amount: "10" })).toMatchObject({ ok: true, fully: false });
    expect(await itemStatuses(orderId)).toEqual(Array(3).fill("AVAILABLE"));

    expect(await refundOrderAction(clinic, { orderId })).toMatchObject({ ok: true, fully: true });
    expect(await itemStatuses(orderId)).toEqual(Array(3).fill("VOIDED"));
    expect(await rawDb.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ status: "REFUNDED" });
  });
});
