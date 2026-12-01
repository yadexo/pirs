/**
 * A quiet re-send of an existing subscription only puts the device back.
 *
 * The client app re-sends the subscription it already has once a day, so a
 * device the server lost is found again (tests/push-sync.test.ts). That must
 * not look like turning notifications on: no "Notifications are on" push
 * every day, no second TURNED_ON in the clinic's tally, and no switching
 * push consent back on for a client who switched it off in their preferences.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { getTenantDb } from "@/lib/tenant-db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

const rbacMocks = vi.hoisted(() => ({ requireCustomerContext: vi.fn(), requireStaffContext: vi.fn(), requirePermission: vi.fn(), requireRole: vi.fn() }));
vi.mock("@/lib/rbac", () => rbacMocks);
const push = vi.hoisted(() => ({ notifyClientQuietly: vi.fn(async () => {}) }));
vi.mock("@/lib/web-push", () => ({
  vapidConfigured: () => true,
  vapidPublicKey: () => "test-public-key",
  notifyClientQuietly: push.notifyClientQuietly,
  sendToClient: vi.fn(async () => ({ sent: 1, removed: 0, failed: 0 })),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const route = await import("@/app/api/push/route");

describe("a quiet re-send", () => {
  const stamp = Date.now();
  let tenantId: string;
  let userId: string;
  let profileId: string;
  const endpoint = `https://push.example.test/${stamp}/device`;

  const post = (body: Record<string, unknown>, host = "login.deza.ai") =>
    route.POST(
      new Request("http://localhost/api/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-host": host, "x-forwarded-for": `10.8.${Math.floor(Math.random() * 250)}.1` },
        body: JSON.stringify(body),
      }),
    );
  const subscription = { endpoint, keys: { p256dh: "p", auth: "a" } };

  beforeAll(async () => {
    tenantId = (await rawDb.tenant.create({ data: { slug: `quiet-${stamp}`, name: "Quiet Clinic" } })).id;
    const user = await rawDb.user.create({ data: { tenantId, email: `quiet-${stamp}@example.com`, passwordHash: "x", role: "CUSTOMER" } });
    userId = user.id;
    profileId = (await rawDb.customerProfile.create({ data: { tenantId, userId, firstName: "Quinn", lastName: "Quiet", pushConsent: false } })).id;
    rbacMocks.requireCustomerContext.mockResolvedValue({
      db: getTenantDb(tenantId),
      user: { id: userId, role: "CUSTOMER", tenantId, customerProfileId: profileId, permissions: [] },
    });
  });
  afterAll(async () => {
    await deleteTenantCompletely(tenantId);
  });
  beforeEach(async () => {
    push.notifyClientQuietly.mockClear();
    await rawDb.pushSubscription.deleteMany({ where: { userId } });
    await rawDb.notificationPromptEvent.deleteMany({ where: { customerProfileId: profileId } });
    await rawDb.rateLimitBucket.deleteMany({ where: { key: { contains: userId } } });
  });

  it("puts back a device the server no longer has, with the origin it is on now", async () => {
    const res = await post({ action: "subscribe", ...subscription, quiet: true });
    expect(res.status).toBe(200);
    const row = await rawDb.pushSubscription.findUniqueOrThrow({ where: { endpoint } });
    expect(row).toMatchObject({ userId, tenantId, p256dh: "p", auth: "a", origin: "https://login.deza.ai" });
  });

  it("sends no welcome push, records no TURNED_ON, and leaves push consent as the client set it", async () => {
    await post({ action: "subscribe", ...subscription, quiet: true });
    expect(push.notifyClientQuietly).not.toHaveBeenCalled();
    expect(await rawDb.notificationPromptEvent.count({ where: { customerProfileId: profileId } })).toBe(0);
    expect((await rawDb.customerProfile.findUniqueOrThrow({ where: { id: profileId } })).pushConsent).toBe(false);
  });

  it("ignores an offers tick sent with it", async () => {
    await post({ action: "subscribe", ...subscription, quiet: true, offers: true });
    expect((await rawDb.customerProfile.findUniqueOrThrow({ where: { id: profileId } })).marketingConsent).toBe(false);
  });

  it("a real subscribe still does all three", async () => {
    await post({ action: "subscribe", ...subscription, surface: "SETTINGS" });
    expect(push.notifyClientQuietly).toHaveBeenCalledTimes(1);
    expect(await rawDb.notificationPromptEvent.count({ where: { customerProfileId: profileId, kind: "TURNED_ON" } })).toBe(1);
    expect((await rawDb.customerProfile.findUniqueOrThrow({ where: { id: profileId } })).pushConsent).toBe(true);
    await rawDb.customerProfile.update({ where: { id: profileId }, data: { pushConsent: false } });
  });

  it("does not use up the client's allowance for real subscribes", async () => {
    for (let i = 0; i < 25; i++) await post({ action: "subscribe", ...subscription, quiet: true });
    expect((await post({ action: "subscribe", ...subscription, surface: "SETTINGS" })).status).toBe(200);
    await rawDb.customerProfile.update({ where: { id: profileId }, data: { pushConsent: false } });
  });
});

/** The app's "is this device stored?" question, answered for the asking client only. */
describe("checking whether this device is stored", () => {
  const stamp = Date.now();
  let tenantId: string;
  const ids: Record<string, string> = {};
  const endpoint = `https://push.example.test/${stamp}/checked`;
  const otherEndpoint = `https://push.example.test/${stamp}/someone-else`;

  const actAs = (who: "me" | "other") =>
    rbacMocks.requireCustomerContext.mockResolvedValue({
      db: getTenantDb(tenantId),
      user: { id: ids[who], role: "CUSTOMER", tenantId, customerProfileId: ids[`${who}Profile`], permissions: [] },
    });
  const check = async (e: string) => {
    const res = await route.POST(
      new Request("http://localhost/api/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "check", endpoint: e }) }),
    );
    return { status: res.status, body: (await res.json()) as { ok?: boolean; stored?: boolean } };
  };

  beforeAll(async () => {
    tenantId = (await rawDb.tenant.create({ data: { slug: `check-${stamp}`, name: "Check Clinic" } })).id;
    for (const who of ["me", "other"] as const) {
      const u = await rawDb.user.create({ data: { tenantId, email: `check-${who}-${stamp}@example.com`, passwordHash: "x", role: "CUSTOMER" } });
      ids[who] = u.id;
      ids[`${who}Profile`] = (await rawDb.customerProfile.create({ data: { tenantId, userId: u.id, firstName: who, lastName: "Check" } })).id;
    }
    await rawDb.pushSubscription.create({ data: { tenantId, userId: ids.other!, endpoint: otherEndpoint, p256dh: "p", auth: "a" } });
  });
  afterAll(async () => {
    await deleteTenantCompletely(tenantId);
  });

  it("says stored for this client's own device, and not stored once the row is gone", async () => {
    actAs("me");
    await rawDb.pushSubscription.create({ data: { tenantId, userId: ids.me!, endpoint, p256dh: "p", auth: "a" } });
    expect(await check(endpoint)).toEqual({ status: 200, body: { ok: true, stored: true } });
    await rawDb.pushSubscription.delete({ where: { endpoint } });
    expect(await check(endpoint)).toEqual({ status: 200, body: { ok: true, stored: false } });
  });

  it("says not stored for another client's device: one client learns nothing about another's", async () => {
    actAs("me");
    expect((await check(otherEndpoint)).body).toEqual({ ok: true, stored: false });
  });

  it("changes nothing", async () => {
    actAs("me");
    const before = await rawDb.pushSubscription.count({ where: { tenantId } });
    await check(endpoint);
    expect(await rawDb.pushSubscription.count({ where: { tenantId } })).toBe(before);
  });
});
