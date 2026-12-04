/**
 * A paid membership period records its charge and grants its credit
 * together, or not at all.
 *
 * docs/security/review-2026-12.md, M-3: "already granted for this invoice?"
 * was answered by the CHARGE billing event, which was written first; the
 * credit, the running total and the CREDIT_GRANT event followed one at a
 * time. A failure after the CHARGE made the webhook answer 500, and Stripe's
 * retry found the CHARGE and skipped the credit for good.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type Stripe from "stripe";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

/** The next membership grant throws once, as a dropped connection would. */
const failOnce = vi.hoisted(() => ({ grant: false }));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/account-credit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account-credit")>();
  return {
    ...actual,
    adjustAccountCredit: (...args: Parameters<typeof actual.adjustAccountCredit>) => {
      if (failOnce.grant && args[1].type === "MEMBERSHIP_GRANT") {
        failOnce.grant = false;
        return Promise.reject(new Error("injected: connection dropped while granting credit"));
      }
      return actual.adjustAccountCredit(...args);
    },
  };
});

const { handleStripeEvent } = await import("@/lib/stripe-webhook");

describe("a paid membership period is all-or-nothing", () => {
  const stamp = Date.now();
  const ACCOUNT = `acct_mpa_${stamp}`;
  let clinic: string;
  let profileId: string;
  let planId: string;
  let n = 0;

  /** An invoice.paid delivery. Each call is a new event id, as a Stripe retry or a duplicate would be. */
  const invoicePaid = (subId: string, invoiceId: string): Stripe.Event =>
    ({
      id: `evt_mpa_${stamp}_${++n}`,
      type: "invoice.paid",
      created: Math.floor(Date.now() / 1000),
      account: ACCOUNT,
      data: {
        object: {
          id: invoiceId,
          object: "invoice",
          subscription: subId,
          amount_paid: 4_900,
          lines: { data: [{ period: { start: Math.floor(Date.now() / 1000), end: Math.floor((Date.now() + 30 * 86_400_000) / 1000) } }] },
        },
      },
    }) as unknown as Stripe.Event;

  const balance = async () => (await rawDb.customerProfile.findUniqueOrThrow({ where: { id: profileId } })).accountCreditBalanceCents;
  const events = (membershipId: string, type: "CHARGE" | "CREDIT_GRANT") => rawDb.membershipBillingEvent.count({ where: { customerMembershipId: membershipId, type } });

  async function pendingMembership() {
    const subId = `sub_mpa_${stamp}_${++n}`;
    const membership = await rawDb.customerMembership.create({
      data: {
        tenantId: clinic,
        customerProfileId: profileId,
        membershipPlanId: planId,
        status: "PENDING",
        stripeSubscriptionId: subId,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      } as never,
    });
    return { membership, subId };
  }

  beforeAll(async () => {
    clinic = (await rawDb.tenant.create({ data: { slug: `mpa-${stamp}`, name: "Period Clinic", stripeAccountId: ACCOUNT, stripeStatus: "ACTIVE", stripeChargesEnabled: true, stripeDetailsSubmitted: true } })).id;
    await rawDb.tenantBranding.create({ data: { tenantId: clinic, businessName: "Period Clinic", currency: "EUR" } });
    const user = await rawDb.user.create({ data: { tenantId: clinic, email: `mpa-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER" } });
    profileId = (await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: user.id, firstName: "Pia", lastName: "Client" } })).id;
    planId = (await rawDb.membershipPlan.create({ data: { tenantId: clinic, name: "Glow Monthly", billingFrequency: "MONTHLY", priceCents: 4_900, includedCreditCents: 1_000 } })).id;
  });

  afterAll(async () => {
    await deleteTenantCompletely(clinic);
  });

  beforeEach(async () => {
    failOnce.grant = false;
    await rawDb.membershipBillingEvent.deleteMany({ where: { tenantId: clinic } });
    await rawDb.customerMembership.deleteMany({ where: { tenantId: clinic } });
    await rawDb.accountCreditTransaction.deleteMany({ where: { tenantId: clinic } });
    await rawDb.customerProfile.update({ where: { id: profileId }, data: { accountCreditBalanceCents: 0 } });
  });

  it("a grant that fails partway is made in full by Stripe's retry", async () => {
    const { membership, subId } = await pendingMembership();

    failOnce.grant = true;
    await expect(handleStripeEvent(invoicePaid(subId, `in_mpa_${stamp}_retry`))).rejects.toThrow(/injected/);

    // Nothing half-done: no charge recorded without its credit, so the retry
    // does not take the charge as "already granted".
    expect(await events(membership.id, "CHARGE")).toBe(0);
    expect(await events(membership.id, "CREDIT_GRANT")).toBe(0);
    expect(await balance()).toBe(0);
    expect((await rawDb.customerMembership.findUniqueOrThrow({ where: { id: membership.id } })).creditBalanceCents).toBe(0);

    await handleStripeEvent(invoicePaid(subId, `in_mpa_${stamp}_retry`));
    expect(await events(membership.id, "CHARGE")).toBe(1);
    expect(await events(membership.id, "CREDIT_GRANT")).toBe(1);
    expect(await balance()).toBe(1_000);
    expect(await rawDb.customerMembership.findUniqueOrThrow({ where: { id: membership.id } })).toMatchObject({ status: "ACTIVE", creditBalanceCents: 1_000 });
  });

  it("five simultaneous deliveries of one invoice grant the credit once", async () => {
    const { membership, subId } = await pendingMembership();
    const invoiceId = `in_mpa_${stamp}_burst`;

    const results = await Promise.allSettled(Array.from({ length: 5 }, () => handleStripeEvent(invoicePaid(subId, invoiceId))));
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);

    expect(await events(membership.id, "CHARGE")).toBe(1);
    expect(await events(membership.id, "CREDIT_GRANT")).toBe(1);
    expect(await balance()).toBe(1_000);
    expect((await rawDb.customerMembership.findUniqueOrThrow({ where: { id: membership.id } })).creditBalanceCents).toBe(1_000);
  });
});
