/**
 * Answering the offers question ("Never miss a discount: send me offers and discounts") (lib/actions/client-app.ts,
 * clientAnswerOffersPromptAction).
 *
 * Yes is an explicit opt-in, recorded like the Settings switch records one.
 * Not now changes nothing but the wait: consent stays off and the client is
 * not marked as having decided, so the question can come back in 30 days.
 * The client answers only for themselves.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { getTenantDb } from "@/lib/tenant-db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";
import { OFFERS_SNOOZE_MS } from "@/lib/offers-prompt";

const rbacMocks = vi.hoisted(() => ({ requireCustomerContext: vi.fn(), requireStaffContext: vi.fn(), requirePermission: vi.fn(), requireRole: vi.fn() }));
vi.mock("@/lib/rbac", () => rbacMocks);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));

const { clientAnswerOffersPromptAction } = await import("@/lib/actions/client-app");

describe("answering the offers question", () => {
  const stamp = Date.now();
  let tenantId: string;
  let slug: string;
  const people: Record<string, { userId: string; profileId: string }> = {};

  const actAs = (who: string) =>
    rbacMocks.requireCustomerContext.mockResolvedValue({
      db: getTenantDb(tenantId),
      user: { id: people[who]!.userId, role: "CUSTOMER", tenantId, customerProfileId: people[who]!.profileId, permissions: [] },
    });
  const profile = (who: string) => rawDb.customerProfile.findUniqueOrThrow({ where: { id: people[who]!.profileId } });

  beforeAll(async () => {
    slug = `offers-${stamp}`;
    tenantId = (await rawDb.tenant.create({ data: { slug, name: "Offers Clinic" } })).id;
    for (const who of ["yes", "later", "bystander"]) {
      const user = await rawDb.user.create({ data: { tenantId, email: `offers-${who}-${stamp}@example.com`, passwordHash: "x", role: "CUSTOMER" } });
      const p = await rawDb.customerProfile.create({ data: { tenantId, userId: user.id, firstName: who, lastName: "Offers" } });
      people[who] = { userId: user.id, profileId: p.id };
    }
  });
  afterAll(async () => {
    await deleteTenantCompletely(tenantId);
  });

  it("Yes switches offers on, recorded as the client's own choice from this question", async () => {
    await rawDb.customerProfile.update({ where: { id: people.yes!.profileId }, data: { offersPromptSnoozedUntil: new Date(Date.now() - 1000) } });
    actAs("yes");
    expect(await clientAnswerOffersPromptAction(slug, "yes")).toEqual({ ok: true });
    const p = await profile("yes");
    expect(p.marketingConsent).toBe(true);
    expect(p.marketingConsentSource).toBe("offers-prompt");
    expect(p.marketingConsentChosenAt).not.toBeNull();
    expect(p.offersPromptSnoozedUntil).toBeNull();
  });

  it("Not now leaves offers off and undecided, and waits 30 days", async () => {
    actAs("later");
    const before = Date.now();
    await clientAnswerOffersPromptAction(slug, "not-now");
    const p = await profile("later");
    expect(p.marketingConsent).toBe(false);
    expect(p.marketingConsentChosenAt).toBeNull();
    expect(p.marketingConsentSource).toBeNull();
    expect(p.offersPromptSnoozedUntil!.getTime()).toBeGreaterThanOrEqual(before + OFFERS_SNOOZE_MS);
    expect(p.offersPromptSnoozedUntil!.getTime()).toBeLessThanOrEqual(Date.now() + OFFERS_SNOOZE_MS);
  });

  it("changes only the asking client's own profile", async () => {
    const p = await profile("bystander");
    expect([p.marketingConsent, p.marketingConsentChosenAt, p.offersPromptSnoozedUntil]).toEqual([false, null, null]);
  });

  it("refuses any other answer", async () => {
    actAs("later");
    await expect(clientAnswerOffersPromptAction(slug, "always" as never)).rejects.toThrow();
  });
});
