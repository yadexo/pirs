/**
 * Every reason a marketing message is not sent leaves one [marketing] line in
 * the logs, so "why didn't this client get the discount?" can be answered
 * from Vercel's logs alone (lib/marketing.ts).
 *
 * The clients a send leaves out before any rule runs (offers off, no device,
 * account not active) matter most: they never reached the per-client checks,
 * so until now nothing at all was written about them.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

const push = vi.hoisted(() => ({ outcome: { sent: 1, removed: 0, failed: 0 } }));
vi.mock("@/lib/web-push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web-push")>()),
  sendToClient: async () => push.outcome,
  notifyClientQuietly: async () => {},
}));

const { sendMarketingTo, marketingAudienceForSend } = await import("@/lib/marketing");
const { sendCampaignNow } = await import("@/lib/campaign-send");

describe("marketing skip log lines", () => {
  const stamp = Date.now();
  let clinic: string;
  const clients: Record<string, { profileId: string; userId: string }> = {};
  let lines: string[];
  let spy: ReturnType<typeof vi.spyOn>;

  /** 10:00 Amsterdam, inside the default 09:00–22:00 window. */
  const daytime = new Date("2026-07-01T08:00:00Z");
  /** 23:00 Amsterdam, outside it. */
  const night = new Date("2026-07-01T21:00:00Z");

  async function makeClient(name: string, opts: { consent: boolean; device: boolean; status?: "ACTIVE" | "DISABLED" }) {
    const user = await rawDb.user.create({
      data: { tenantId: clinic, email: `${name}-${stamp}@example.com`, passwordHash: "x", role: "CUSTOMER", status: opts.status ?? "ACTIVE" },
    });
    const profile = await rawDb.customerProfile.create({
      data: { tenantId: clinic, userId: user.id, firstName: name, lastName: "Log", marketingConsent: opts.consent },
    });
    if (opts.device) {
      await rawDb.pushSubscription.create({ data: { tenantId: clinic, userId: user.id, endpoint: `https://push.example.test/${name}-${stamp}`, p256dh: "p", auth: "a" } });
    }
    clients[name] = { profileId: profile.id, userId: user.id };
  }
  const target = (name: string, consent = true) => ({ customerProfileId: clients[name]!.profileId, userId: clients[name]!.userId, marketingConsent: consent });
  const only = () => lines.filter((l) => l.startsWith("[marketing]"));

  beforeAll(async () => {
    clinic = (await rawDb.tenant.create({ data: { slug: `mlog-${stamp}`, name: "Log Clinic" } })).id;
    await makeClient("reachable", { consent: true, device: true });
    await makeClient("offersoff", { consent: false, device: true });
    await makeClient("nodevice", { consent: true, device: false });
    await makeClient("disabled", { consent: true, device: true, status: "DISABLED" });
  });
  afterAll(async () => {
    await deleteTenantCompletely(clinic);
  });
  beforeEach(() => {
    lines = [];
    push.outcome = { sent: 1, removed: 0, failed: 0 };
    spy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  });
  afterEach(() => spy.mockRestore());

  describe("at the per-client gate", () => {
    it("says no-consent, with the clinic, client and campaign ids", async () => {
      await sendMarketingTo(target("offersoff", false), { tenantId: clinic, campaignId: "camp-1", now: daytime, message: { title: "t", body: "b" } });
      expect(only()).toEqual([`[marketing] not sent: no-consent (offers and promotions off) clinic=${clinic} client=${clients.offersoff!.profileId} campaign=camp-1`]);
    });

    it("says quiet-hours, with the window it was judged against", async () => {
      await sendMarketingTo(target("reachable"), { tenantId: clinic, now: night, message: { title: "t", body: "b" } });
      expect(only()).toHaveLength(1);
      expect(only()[0]).toContain("not sent: quiet-hours");
      expect(only()[0]).toContain("window=09:00-22:00 Europe/Amsterdam");
      expect(only()[0]).toContain("campaign=none");
    });

    it("says already-today, with the count and the limit", async () => {
      await rawDb.notificationDelivery.create({ data: { tenantId: clinic, customerProfileId: clients.reachable!.profileId, channel: "PUSH", status: "SENT", sentAt: daytime } });
      try {
        await sendMarketingTo(target("reachable"), { tenantId: clinic, now: daytime, message: { title: "t", body: "b" } });
        expect(only()).toHaveLength(1);
        expect(only()[0]).toContain("not sent: already-today (daily limit reached)");
        expect(only()[0]).toContain("sentToday=1 dailyLimit=1");
      } finally {
        await rawDb.notificationDelivery.deleteMany({ where: { tenantId: clinic } });
      }
    });

    it("says no-devices, and whether the devices were missing or all failed", async () => {
      push.outcome = { sent: 0, removed: 0, failed: 0 };
      await sendMarketingTo(target("reachable"), { tenantId: clinic, now: daytime, exemptFromDailyCap: true, message: { title: "t", body: "b" } });
      push.outcome = { sent: 0, removed: 0, failed: 2 };
      await sendMarketingTo(target("reachable"), { tenantId: clinic, now: daytime, exemptFromDailyCap: true, message: { title: "t", body: "b" } });
      expect(only()[0]).toContain("not sent: no-devices (none stored, or all removed)");
      expect(only()[1]).toContain("not sent: no-devices (every device failed, see [web-push])");
      expect(only()[1]).toContain("failed=2");
    });

    it("says nothing when it sends", async () => {
      await sendMarketingTo(target("reachable"), { tenantId: clinic, now: daytime, exemptFromDailyCap: true, message: { title: "t", body: "b" } });
      expect(only()).toEqual([]);
      await rawDb.notificationDelivery.deleteMany({ where: { tenantId: clinic } });
    });
  });

  describe("before the gate: who the audience left out", () => {
    it("names the rule one client fell at", async () => {
      for (const name of ["offersoff", "nodevice", "disabled"]) {
        expect(await marketingAudienceForSend(clinic, clients[name]!.profileId, "camp-2")).toEqual([]);
      }
      expect(only()).toEqual([
        `[marketing] not sent: no-consent (offers and promotions off) clinic=${clinic} client=${clients.offersoff!.profileId} campaign=camp-2`,
        `[marketing] not sent: no-devices (no device stored for this client) clinic=${clinic} client=${clients.nodevice!.profileId} campaign=camp-2`,
        `[marketing] not sent: account-not-active (status DISABLED) clinic=${clinic} client=${clients.disabled!.profileId} campaign=camp-2`,
      ]);
    });

    it("says nothing about a client who is in it", async () => {
      expect(await marketingAudienceForSend(clinic, clients.reachable!.profileId, null)).toHaveLength(1);
      expect(only()).toEqual([]);
    });

    it("counts everyone left out of a send to the whole clinic", async () => {
      expect(await marketingAudienceForSend(clinic, null, "camp-3")).toHaveLength(1);
      expect(only()).toEqual([
        `[marketing] audience clinic=${clinic} campaign=camp-3 clients=4 reachable=1 no-consent=1 no-devices=1 account-not-active=1`,
      ]);
    });
  });

  it("says when a campaign was cancelled because its offer ended", async () => {
    const promotion = await rawDb.promotion.create({
      data: { tenantId: clinic, title: "Gone", startAt: new Date("2026-01-01T00:00:00Z"), endAt: new Date("2026-02-01T00:00:00Z"), discountType: "PERCENT", discountValue: 10 },
    });
    const campaign = await rawDb.notificationCampaign.create({
      data: { tenantId: clinic, name: "Gone", channel: "PUSH", body: "b", marketing: true, promotionId: promotion.id, status: "SENDING" },
    });
    await sendCampaignNow(campaign.id, daytime);
    expect(only()).toEqual([`[marketing] not sent: cancelled (offer-ended) clinic=${clinic} client=none campaign=${campaign.id}`]);
  });

  it("never writes a client's email or name", async () => {
    await sendMarketingTo(target("offersoff", false), { tenantId: clinic, now: daytime, message: { title: "t", body: "b" } });
    await marketingAudienceForSend(clinic, clients.nodevice!.profileId, null);
    await marketingAudienceForSend(clinic, null, null);
    for (const line of only()) {
      expect(line).not.toMatch(/@example\.com|offersoff Log|nodevice Log/);
    }
  });
});
