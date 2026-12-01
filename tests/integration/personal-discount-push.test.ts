/**
 * A personal discount's push opens the clinic's shop, not a page that does
 * not exist.
 *
 * Push messages carry paths inside the clinic's app ("/shop"); deliver()
 * puts each device's own prefix in front (lib/push-base-path.ts). This one
 * carried the prefix as well, so a tap opened /<clinic>/<clinic>/shop. The
 * birthday greeting had the same mistake (tests/integration/marketing.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";
import { ENROLLED } from "../helpers/enrolled";

const authMock = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => authMock);
vi.mock("@/client-auth", () => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));
const sent = vi.hoisted(() => [] as { url?: string; icon?: string }[]);
vi.mock("@/lib/web-push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web-push")>()),
  vapidConfigured: () => true,
  sendToClient: async (_userId: string, message: { url?: string; icon?: string }) => {
    sent.push({ url: message.url, icon: message.icon });
    return { sent: 1, removed: 0, failed: 0 };
  },
}));

const { givePersonalDiscountAction } = await import("@/lib/actions/personal-discount");

describe("a personal discount's push", () => {
  const stamp = Date.now();
  let clinic: string;
  let clientProfileId: string;

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    clinic = (await rawDb.tenant.create({ data: { slug: `pdp-${stamp}`, name: "Personal Discount Clinic" } })).id;
    const owner = await rawDb.user.create({ data: { tenantId: clinic, email: `pdp-owner-${stamp}@example.com`, passwordHash: "x", role: "TENANT_ADMIN", twoFactor: ENROLLED } });
    await rawDb.staffProfile.create({ data: { tenantId: clinic, userId: owner.id, firstName: "Petra", lastName: "Owner" } });
    authMock.auth.mockResolvedValue({
      user: { id: owner.id, email: owner.email, name: "Petra", role: "TENANT_ADMIN", tenantId: clinic, tenantSlug: null, staffProfileId: null, customerProfileId: null, permissions: "ALL" },
    });
    const client = await rawDb.user.create({ data: { tenantId: clinic, email: `pdp-client-${stamp}@example.com`, passwordHash: "x", role: "CUSTOMER" } });
    clientProfileId = (await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: client.id, firstName: "Cas", lastName: "Client", marketingConsent: true } })).id;
    await rawDb.pushSubscription.create({ data: { tenantId: clinic, userId: client.id, endpoint: `https://push.example.test/${stamp}`, p256dh: "p", auth: "a" } });
  });
  afterAll(async () => {
    await deleteTenantCompletely(clinic);
  });

  it("links to /shop inside the clinic's app, for deliver() to place", async () => {
    // Noon in Amsterdam, inside any clinic's sending hours, whenever this runs.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-01T10:00:00Z"));
    try {
      const result = await givePersonalDiscountAction(clinic, { customerProfileId: clientProfileId, percent: 10, days: 7 });
      expect(result).toMatchObject({ ok: true, notified: 1, heldUntil: null });
    } finally {
      vi.useRealTimers();
    }
    expect(sent).toEqual([{ url: "/shop", icon: "/app-icon/192.png" }]);
  });
});
