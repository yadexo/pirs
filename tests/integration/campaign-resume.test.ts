/**
 * A campaign goes out in batches, stops before the time limit, and the
 * marketing cron finishes whatever a run did not, without sending anyone the
 * message twice.
 *
 * docs/security/review-2026-12.md:
 * - J-1: a campaign cut off partway stayed SENDING for ever, and one whose
 *   send threw was sent to the whole audience again.
 * - J-2: clients were sent to one at a time, so a campaign to a few
 *   thousand did not fit in one function run.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

/** The fake push service: who was sent what, how many at once, and what to do instead. */
const push = vi.hoisted(() => ({
  sent: [] as string[],
  inFlight: 0,
  maxInFlight: 0,
  /** Called before each send; may throw, or return 0 for "no device took it". */
  hook: null as null | ((userId: string, nth: number) => Promise<number | void> | number | void),
}));
vi.mock("@/lib/web-push", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-push")>();
  return {
    ...actual,
    sendToClient: async (userId: string) => {
      push.inFlight += 1;
      push.maxInFlight = Math.max(push.maxInFlight, push.inFlight);
      try {
        // Lets the rest of the batch start, so being sent at once shows.
        await new Promise((r) => setTimeout(r, 5));
        const devices = (await push.hook?.(userId, push.sent.length + 1)) ?? 1;
        if (devices === 0) return { sent: 0, removed: 0, failed: 1 };
        push.sent.push(userId);
        return { sent: 1, removed: 0, failed: 0 };
      } finally {
        push.inFlight -= 1;
      }
    },
    notifyClientQuietly: async () => {},
  };
});

const { sendCampaignNow, SENDING_ABANDONED_MS } = await import("@/lib/campaign-send");
const { runMarketing } = await import("@/lib/cron/marketing");

describe("campaigns that don't fit in one run", () => {
  const stamp = Date.now();
  let clinic: string;
  const clients: { profileId: string; userId: string }[] = [];
  /** 10:00 in Amsterdam, inside the sending hours. */
  const daytime = new Date("2026-07-01T08:00:00Z");
  /** 23:00 in Amsterdam, outside them. */
  const night = new Date("2026-07-01T21:00:00Z");
  const AUDIENCE = 60;

  async function campaign(data: { status: "SENDING" | "SCHEDULED"; scheduledAt?: Date; ignoreDailyLimit?: boolean }) {
    return (
      await rawDb.notificationCampaign.create({
        data: { tenantId: clinic, name: "Spring", channel: "PUSH", body: "20% off", marketing: true, ignoreDailyLimit: data.ignoreDailyLimit ?? true, ...data },
        select: { id: true },
      })
    ).id;
  }
  const row = (id: string) => rawDb.notificationCampaign.findUniqueOrThrow({ where: { id } });
  /** Each client the push service took it for, and how often. */
  const timesEach = () => {
    const counts = new Map<string, number>();
    for (const u of push.sent) counts.set(u, (counts.get(u) ?? 0) + 1);
    return counts;
  };

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    clinic = (await rawDb.tenant.create({ data: { slug: `resume-${stamp}`, name: "Resume Clinic" } })).id;
    await rawDb.tenantBranding.create({ data: { tenantId: clinic, businessName: "Resume Clinic", currency: "EUR" } });
    for (let i = 0; i < AUDIENCE; i++) {
      const user = await rawDb.user.create({ data: { tenantId: clinic, email: `r${i}-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER" } });
      const profile = await rawDb.customerProfile.create({ data: { tenantId: clinic, userId: user.id, firstName: "C", lastName: `${i}`, marketingConsent: true } });
      await rawDb.pushSubscription.create({ data: { tenantId: clinic, userId: user.id, endpoint: `https://push.example/r${i}-${stamp}`, p256dh: "k", auth: "a" } });
      clients.push({ profileId: profile.id, userId: user.id });
    }
    // The order the audience is read in.
    clients.sort((a, b) => (a.profileId < b.profileId ? -1 : 1));
  }, 120_000);

  afterAll(async () => {
    await deleteTenantCompletely(clinic);
  });

  beforeEach(async () => {
    push.sent = [];
    push.inFlight = 0;
    push.maxInFlight = 0;
    push.hook = null;
    await rawDb.notificationDelivery.deleteMany({ where: { tenantId: clinic } });
    await rawDb.notificationCampaign.deleteMany({ where: { tenantId: clinic } });
  });

  afterEach(() => vi.restoreAllMocks());

  it("sends in batches of 25, stops when out of time, and the next marketing run finishes it — nobody twice", async () => {
    const id = await campaign({ status: "SENDING" });
    // One client's devices all fail: left out for good, and counted once.
    const noDevice = clients[3]!.userId;
    // The clock jumps past the budget once the first batch is under way.
    const realNow = Date.now.bind(Date);
    let jumped = false;
    push.hook = (userId) => {
      if (!jumped) {
        jumped = true;
        vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60 * 60 * 1000);
      }
      return userId === noDevice ? 0 : undefined;
    };

    const first = await sendCampaignNow(id, daytime, realNow() + 20_000);
    vi.restoreAllMocks();

    expect(first).toMatchObject({ finished: false, cancelled: null });
    expect(push.maxInFlight).toBe(25);
    expect(push.sent).toHaveLength(24);
    const halfway = await row(id);
    expect(halfway).toMatchObject({ status: "SENDING", devicesReached: 24, skippedNoDevices: 1 });
    // Marked as nobody's, so the very next run takes it over.
    expect(halfway.updatedAt.getTime()).toBeLessThan(daytime.getTime() - SENDING_ABANDONED_MS);

    push.hook = (userId) => (userId === noDevice ? 0 : undefined);
    const run = await runMarketing(daytime);
    expect(run).toMatchObject({ campaignsResumed: 1, campaigns: 1, campaignsUnfinished: 0 });

    const each = timesEach();
    expect(each.size).toBe(AUDIENCE - 1);
    expect([...each.values()].every((n) => n === 1)).toBe(true);
    expect(each.has(noDevice)).toBe(false);
    expect(await row(id)).toMatchObject({ status: "SENT", devicesReached: AUDIENCE - 1, skippedNoDevices: 1, outcomeNote: "1 client: no notifications turned on" });
  });

  it("takes over a campaign whose run was killed, but only once it has been quiet for 15 minutes", async () => {
    const id = await campaign({ status: "SENDING" });
    // The killed run reached the first ten.
    await rawDb.notificationDelivery.createMany({
      data: clients.slice(0, 10).map((c) => ({ tenantId: clinic, campaignId: id, customerProfileId: c.profileId, channel: "PUSH" as const, status: "SENT" as const, sentAt: daytime })),
    });
    await rawDb.notificationCampaign.update({ where: { id }, data: { devicesReached: 10, updatedAt: new Date(daytime.getTime() - 5 * 60 * 1000) } });

    // Still someone's: five minutes is a run that may yet be sending.
    expect(await runMarketing(daytime)).toMatchObject({ campaignsResumed: 0 });
    expect(push.sent).toHaveLength(0);

    await rawDb.notificationCampaign.update({ where: { id }, data: { updatedAt: new Date(daytime.getTime() - 16 * 60 * 1000) } });
    expect(await runMarketing(daytime)).toMatchObject({ campaignsResumed: 1, campaigns: 1 });
    expect(push.sent).toHaveLength(AUDIENCE - 10);
    expect(push.sent).not.toContain(clients[0]!.userId);
    expect(await row(id)).toMatchObject({ status: "SENT", devicesReached: AUDIENCE });
  });

  it("a send that throws partway is retried without sending anyone twice, and what did go out is still counted", async () => {
    const id = await campaign({ status: "SCHEDULED", scheduledAt: new Date(daytime.getTime() - 60_000) });
    const unlucky = clients[30]!.userId;
    push.hook = (userId) => {
      if (userId === unlucky) throw new Error("database went away");
    };

    const first = await runMarketing(daytime);
    expect(first).toMatchObject({ campaigns: 0 });
    // Put back for the next run, with the batch around the failure still counted.
    expect(await row(id)).toMatchObject({ status: "SCHEDULED", devicesReached: AUDIENCE - 1 - 10 });

    push.hook = null;
    expect(await runMarketing(daytime)).toMatchObject({ campaigns: 1 });
    const each = timesEach();
    expect(each.size).toBe(AUDIENCE);
    expect([...each.values()].every((n) => n === 1)).toBe(true);
    expect(await row(id)).toMatchObject({ status: "SENT", devicesReached: AUDIENCE });
  });

  it("a campaign left unfinished waits out the night, still SENDING, and goes on in the morning", async () => {
    const id = await campaign({ status: "SENDING" });
    await rawDb.notificationCampaign.update({ where: { id }, data: { updatedAt: new Date(night.getTime() - 16 * 60 * 1000) } });

    expect(await runMarketing(night)).toMatchObject({ campaignsResumed: 0 });
    expect(push.sent).toHaveLength(0);
    expect((await row(id)).status).toBe("SENDING");

    const morning = new Date(night.getTime() + 11 * 60 * 60 * 1000);
    expect(await runMarketing(morning)).toMatchObject({ campaignsResumed: 1, campaigns: 1 });
    expect(push.sent).toHaveLength(AUDIENCE);
  });

  it("sent straight away at night (the hours closed after it was claimed), it pauses instead of skipping everyone", async () => {
    const id = await campaign({ status: "SENDING" });
    expect(await sendCampaignNow(id, night)).toMatchObject({ finished: false });
    expect(push.sent).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: "SENDING", skippedOutsideHours: 0, outcomeNote: expect.stringContaining("Paused until") });
    expect(await rawDb.notificationDelivery.count({ where: { campaignId: id } })).toBe(0);
  });
});
