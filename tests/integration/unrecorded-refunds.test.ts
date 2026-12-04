/**
 * prisma/unrecorded-refunds.ts finds the refunds at Stripe that have no row
 * here (docs/security/review-2026-12.md, W-2), and nothing else.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

vi.mock("server-only", () => ({}));
const { collect } = await import("../../prisma/unrecorded-refunds");
type Refund = import("../../prisma/unrecorded-refunds").StripeRefundLike;

describe("listing refunds at Stripe with no row here", () => {
  const stamp = Date.now();
  const ACCOUNT = `acct_unrec_${stamp}`;
  const OTHER = `acct_unrec_other_${stamp}`;
  let clinic: string;
  let other: string;
  let paymentId: string;
  let ownRowId: string;
  const pi = `pi_unrec_${stamp}`;

  const refund = (id: string, intent: string, extra: Partial<Refund> = {}): Refund => ({
    id,
    amount: 1_000,
    status: "succeeded",
    created: Math.floor(Date.now() / 1000),
    currency: "eur",
    payment_intent: intent,
    metadata: {},
    ...extra,
  });
  const atStripe: Record<string, Refund[]> = {};
  const list = (account: string) =>
    (async function* () {
      yield* atStripe[account] ?? [];
    })();

  beforeAll(async () => {
    clinic = (await rawDb.tenant.create({ data: { slug: `unrec-${stamp}`, name: "Unrecorded Clinic" } })).id;
    other = (await rawDb.tenant.create({ data: { slug: `unrec-o-${stamp}`, name: "Other Clinic" } })).id;
    const cu = await rawDb.user.create({ data: { tenantId: clinic, email: `unrec-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER" } });
    const profile = await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: cu.id, firstName: "Cara", lastName: "Client" } });
    const order = await rawDb.order.create({
      data: { tenantId: clinic, customerProfileId: profile.id, orderNumber: `UNREC-${stamp}`, status: "PAID", subtotalCents: 9_000, totalCents: 9_000, currency: "EUR" },
    });
    paymentId = (
      await rawDb.payment.create({
        data: { tenantId: clinic, orderId: order.id, provider: "STRIPE", providerPaymentId: pi, stripeAccountId: ACCOUNT, amountCents: 9_000, currency: "EUR", status: "SUCCEEDED" } as never,
      })
    ).id;
    // One refund recorded by Stripe's id, one made from the app and matched by our own id.
    await rawDb.refund.create({ data: { tenantId: clinic, paymentId, amountCents: 1_000, status: "SUCCEEDED", providerRefundId: "re_known" } });
    ownRowId = (await rawDb.refund.create({ data: { tenantId: clinic, paymentId, amountCents: 1_000, status: "PENDING" } })).id;

    atStripe[ACCOUNT] = [
      refund("re_known", pi),
      refund("re_app", pi, { metadata: { refundId: ownRowId } }),
      refund("re_dashboard", pi, { amount: 2_500 }),
      // An intent we have no payment for is not ours to report.
      refund("re_not_ours", "pi_someone_else"),
    ];
    atStripe[OTHER] = [refund("re_other_clinic", "pi_other")];
  });

  afterAll(async () => {
    await deleteTenantCompletely(clinic);
    await deleteTenantCompletely(other);
  });

  it("reports only the Dashboard refund, with its clinic and order", async () => {
    const { unrecorded, accounts } = await collect(list, `unrec-${stamp}`);
    expect(accounts).toBe(1);
    expect(unrecorded).toEqual([
      expect.objectContaining({ clinic: `unrec-${stamp}`, orderNumber: `UNREC-${stamp}`, paymentId, account: ACCOUNT, refundId: "re_dashboard", amountCents: 2_500 }),
    ]);
  });

  it("writes nothing", async () => {
    const before = await rawDb.refund.count({ where: { paymentId } });
    await collect(list, `unrec-${stamp}`);
    expect(await rawDb.refund.count({ where: { paymentId } })).toBe(before);
  });
});
