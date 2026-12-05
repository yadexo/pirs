import "server-only";
import { rawDb } from "@/lib/db";
import { formatWindowTime, isWithinWindow, localDayRange, windowFrom, type SendingWindow } from "@/lib/marketing-window";
import { notifyClientQuietly, sendToClient, type PushMessage } from "@/lib/web-push";

/**
 * Sending marketing to clients, with the rules that make it bearable.
 *
 * Everything promotional goes through `sendMarketingTo`. It refuses, quietly
 * and per client, when the client has offers switched off, when the hour is
 * unsociable, or when this clinic has already sent them something today. A
 * clinic cannot opt out of those checks by calling something else: the plain
 * senders in lib/web-push.ts are for service messages, and this is the only
 * path the campaign and birthday code uses.
 *
 * Every send is written to NotificationDelivery — which is both the record a
 * clinic reads back and the thing the daily cap counts.
 */

export type MarketingSkip = "no-consent" | "quiet-hours" | "already-today" | "no-devices";

export interface MarketingOutcome {
  sent: number;
  skipped: MarketingSkip | null;
}

export interface MarketingTarget {
  customerProfileId: string;
  userId: string;
  marketingConsent: boolean;
}

interface SendOptions {
  tenantId: string;
  campaignId?: string | null;
  message: PushMessage;
  now?: Date;
  /**
   * The clinic's own sending window. Passed in by callers that already have
   * it — a campaign to 400 clients shouldn't read the same row 400 times —
   * and looked up here when they don't.
   */
  window?: SendingWindow;
  /** The clinic's own limit, read once per audience. Zero means no limit. */
  dailyLimit?: number;
  /**
   * Birthdays and personal discounts are addressed to one client about their
   * own thing, so they don't spend the daily allowance for the clinic's
   * general marketing — and neither does a message the clinic has
   * deliberately marked as reaching everyone. Consent and the sending hours
   * still apply either way.
   */
  exemptFromDailyCap?: boolean;
}

/*
 * Why a marketing message did not go, one [marketing] line each, so Vercel's
 * logs can answer "why did this client not get it?" without the database
 * (tests/integration/marketing-skip-logging.test.ts). Ids only: never a name,
 * an address or the message itself.
 */
type LogFields = Record<string, string | number | null | undefined>;
function fieldsOf(fields: LogFields): string {
  return Object.entries(fields)
    .map(([k, v]) => `${k}=${v ?? "none"}`)
    .join(" ");
}

/** One marketing message that was not sent, and why. */
export function logMarketingSkip(reason: string, fields: LogFields): void {
  console.info(`[marketing] not sent: ${reason} ${fieldsOf(fields)}`);
}

/** "09:00-22:00 Europe/Amsterdam", for log lines. */
export function windowText(window: SendingWindow): string {
  return `${formatWindowTime(window.startMinutes)}-${formatWindowTime(window.endMinutes)} ${window.timeZone}`;
}

export interface MarketingRules {
  window: SendingWindow;
  /** Messages per client per day. Zero means the clinic set no limit. */
  dailyLimit: number;
}

/**
 * How this clinic may send: its hours, in its timezone, and how often one
 * client may hear from it in a day. Read at send time, never cached across
 * a run, so changing either takes effect on the next message.
 */
export async function marketingRulesFor(tenantId: string): Promise<MarketingRules> {
  const [settings, branding] = await Promise.all([
    rawDb.tenantSettings.findFirst({
      where: { tenantId },
      select: { marketingWindowStartMinutes: true, marketingWindowEndMinutes: true, marketingDailyLimit: true },
    }),
    rawDb.tenantBranding.findFirst({ where: { tenantId }, select: { timeZone: true } }),
  ]);
  return {
    window: windowFrom(settings, branding?.timeZone),
    // A negative number in the column would mean "never send", which no
    // clinic can choose; treat it as the default rather than silence.
    dailyLimit: settings && settings.marketingDailyLimit >= 0 ? settings.marketingDailyLimit : 1,
  };
}

/** Just the hours, for the callers that only schedule. */
export async function marketingWindowFor(tenantId: string): Promise<SendingWindow> {
  return (await marketingRulesFor(tenantId)).window;
}

/**
 * How many marketing messages this clinic has already sent this client today,
 * counted in the clinic's own day.
 */
export async function sentTodayCount(tenantId: string, customerProfileId: string, now: Date): Promise<number> {
  const { start, end } = localDayRange(now);
  const count = await rawDb.notificationDelivery.count({
    where: {
      tenantId,
      customerProfileId,
      channel: "PUSH",
      status: { in: ["SENT", "DELIVERED", "OPENED", "CLICKED"] },
      sentAt: { gte: start, lt: end },
      // Every row here is marketing: a service message goes out through
      // notifyClientQuietly and writes nothing. Filtering on a campaign id
      // would let a marketing send that isn't part of a campaign slip past the
      // cap and give the client a second message the same day.
    },
  });
  return count;
}

/** Whether this client has had all the clinic allows today. Zero = no limit. */
export function overDailyLimit(sentToday: number, dailyLimit: number): boolean {
  return dailyLimit > 0 && sentToday >= dailyLimit;
}

/**
 * One marketing message to one client, if all three rules allow it.
 *
 * Returns why it didn't send rather than throwing: a campaign to 400 clients
 * skips some of them by design, and that is a normal result, not an error.
 */
export async function sendMarketingTo(target: MarketingTarget, options: SendOptions): Promise<MarketingOutcome> {
  const now = options.now ?? new Date();

  // The client's own switch comes first: no consent, no message, whatever the
  // clinic scheduled.
  const who = { clinic: options.tenantId, client: target.customerProfileId, campaign: options.campaignId };
  if (!target.marketingConsent) {
    logMarketingSkip("no-consent (offers and promotions off)", who);
    return { sent: 0, skipped: "no-consent" };
  }

  // The window is checked at the moment of sending, not when scheduled — a
  // job that runs late must not deliver at 23:00 because 20:55 was fine.
  const rules = options.window && options.dailyLimit !== undefined
    ? { window: options.window, dailyLimit: options.dailyLimit }
    : await marketingRulesFor(options.tenantId);
  if (!isWithinWindow(now, rules.window)) {
    logMarketingSkip("quiet-hours (outside the clinic's sending hours)", { ...who, window: windowText(rules.window) });
    return { sent: 0, skipped: "quiet-hours" };
  }

  if (!options.exemptFromDailyCap) {
    const sentToday = await sentTodayCount(options.tenantId, target.customerProfileId, now);
    if (overDailyLimit(sentToday, rules.dailyLimit)) {
      logMarketingSkip("already-today (daily limit reached)", { ...who, sentToday, dailyLimit: rules.dailyLimit });
      return { sent: 0, skipped: "already-today" };
    }
  }

  const result = await sendToClient(target.userId, options.message);
  if (result.sent === 0) {
    // Devices that exist but all failed are logged per device by
    // lib/web-push.ts ("[web-push] send failed"); said here too, so the two
    // lines can be read together.
    logMarketingSkip(result.failed > 0 ? "no-devices (every device failed, see [web-push])" : "no-devices (none stored, or all removed)", {
      ...who,
      failed: result.failed,
      removed: result.removed,
    });
    return { sent: 0, skipped: "no-devices" };
  }

  await rawDb.notificationDelivery.create({
    data: {
      tenantId: options.tenantId,
      campaignId: options.campaignId ?? null,
      customerProfileId: target.customerProfileId,
      channel: "PUSH",
      status: "SENT",
      sentAt: now,
    },
  });

  return { sent: result.sent, skipped: null };
}

/** Everyone a clinic may market to: its own clients, with a device and consent. */
export async function marketingAudience(tenantId: string, customerProfileId?: string | null): Promise<MarketingTarget[]> {
  const profiles = await rawDb.customerProfile.findMany({
    where: {
      tenantId,
      ...(customerProfileId ? { id: customerProfileId } : {}),
      marketingConsent: true,
      user: { status: "ACTIVE", pushSubscriptions: { some: {} } },
    },
    select: { id: true, userId: true, marketingConsent: true },
    // Everyone, in a fixed order. There was a cap of 5,000 here that nothing
    // reported, so clients past it never heard anything; a campaign now sends
    // in batches and resumes where it stopped (lib/campaign-send.ts), so it
    // is not needed (docs/security/review-2026-12.md, J-2).
    orderBy: { id: "asc" },
  });
  return profiles.map((p) => ({ customerProfileId: p.id, userId: p.userId, marketingConsent: p.marketingConsent }));
}

/**
 * The audience for an actual send, with a log line for everyone left out of
 * it. `marketingAudience` drops clients without consent, without a device or
 * with an account that isn't active before any rule runs, so they never reach
 * the per-client checks in `sendMarketingTo` and would leave no trace at all.
 */
export async function marketingAudienceForSend(
  tenantId: string,
  customerProfileId: string | null | undefined,
  campaignId: string | null | undefined,
): Promise<MarketingTarget[]> {
  const targets = await marketingAudience(tenantId, customerProfileId);
  const scope = { tenantId, ...(customerProfileId ? { id: customerProfileId } : {}) };

  if (customerProfileId) {
    if (targets.length > 0) return targets;
    // One client: say exactly which rule they fell at.
    const profile = await rawDb.customerProfile.findFirst({
      where: scope,
      select: { marketingConsent: true, user: { select: { status: true, _count: { select: { pushSubscriptions: true } } } } },
    });
    const reason = !profile
      ? "not-in-audience (no such client at this clinic)"
      : !profile.marketingConsent
        ? "no-consent (offers and promotions off)"
        : profile.user?.status !== "ACTIVE"
          ? `account-not-active (status ${profile.user?.status ?? "none"})`
          : "no-devices (no device stored for this client)";
    logMarketingSkip(reason, { clinic: tenantId, client: customerProfileId, campaign: campaignId });
    return targets;
  }

  // Everyone: counts, not a line per client.
  const [total, noConsent, noDevice, notActive] = await Promise.all([
    rawDb.customerProfile.count({ where: scope }),
    rawDb.customerProfile.count({ where: { ...scope, marketingConsent: false } }),
    rawDb.customerProfile.count({ where: { ...scope, marketingConsent: true, user: { status: "ACTIVE", pushSubscriptions: { none: {} } } } }),
    rawDb.customerProfile.count({ where: { ...scope, marketingConsent: true, user: { status: { not: "ACTIVE" } } } }),
  ]);
  console.info(
    `[marketing] audience ${fieldsOf({ clinic: tenantId, campaign: campaignId, clients: total, reachable: targets.length, "no-consent": noConsent, "no-devices": noDevice, "account-not-active": notActive })}`,
  );
  return targets;
}

export interface CampaignSendResult {
  devices: number;
  clients: number;
  skipped: Record<MarketingSkip, number>;
}

/** How many clients are sent to at once. */
export const SEND_BATCH = 25;

export interface CampaignRun {
  /** Epoch ms after which no new batch is started. Unset: the whole audience. */
  stopAt?: number;
  /** Called with each batch's own counts once the batch is done. */
  onBatch?: (batch: CampaignSendResult) => Promise<void>;
  /** For the tests. */
  batchSize?: number;
}

const noSkips = (): Record<MarketingSkip, number> => ({ "no-consent": 0, "quiet-hours": 0, "already-today": 0, "no-devices": 0 });

/**
 * Sends one message to a whole audience, counting what happened to each.
 *
 * In batches of SEND_BATCH clients sent to at once. They went one at a time,
 * so a campaign to a few thousand did not fit in one function run
 * (docs/security/review-2026-12.md, J-2). With `run.stopAt` no batch starts
 * after that time, and `finished` says whether everyone was reached; the
 * caller resumes the rest later.
 *
 * In a campaign, a client left out for a reason that will still hold — no
 * consent, the day's limit, no device — gets a delivery row marked FAILED
 * with the reason, as one who was sent it gets a SENT one. A resumed send
 * passes over everyone with a row, so nobody gets it twice and nobody is
 * counted twice. The hours are not such a reason: a client left out for them
 * gets no row and is tried again.
 */
export async function sendMarketingCampaign(
  tenantId: string,
  targets: MarketingTarget[],
  options: SendOptions,
  run: CampaignRun = {},
): Promise<CampaignSendResult & { finished: boolean }> {
  const skipped = noSkips();
  let devices = 0;
  let clients = 0;
  const size = run.batchSize ?? SEND_BATCH;

  // Read once for the whole audience rather than per client.
  const rules = await marketingRulesFor(tenantId);

  for (let i = 0; i < targets.length; i += size) {
    if (run.stopAt !== undefined && Date.now() >= run.stopAt) return { devices, clients, skipped, finished: false };

    const batch = targets.slice(i, i + size);
    // Settled, not all-or-nothing: if one client's send throws, the others in
    // the batch were still sent, and are still counted and recorded below
    // before the error goes up.
    const outcomes = await Promise.allSettled(
      batch.map((target) => sendMarketingTo(target, { ...options, tenantId, window: rules.window, dailyLimit: rules.dailyLimit })),
    );

    const counts: CampaignSendResult = { devices: 0, clients: 0, skipped: noSkips() };
    const settled: { customerProfileId: string; reason: MarketingSkip }[] = [];
    let failure: unknown = null;
    outcomes.forEach((result, n) => {
      if (result.status === "rejected") {
        failure ??= result.reason;
        return;
      }
      const outcome = result.value;
      if (outcome.skipped) {
        counts.skipped[outcome.skipped] += 1;
        if (outcome.skipped !== "quiet-hours") settled.push({ customerProfileId: batch[n]!.customerProfileId, reason: outcome.skipped });
      } else {
        counts.devices += outcome.sent;
        counts.clients += 1;
      }
    });
    if (options.campaignId && settled.length) {
      await rawDb.notificationDelivery.createMany({
        data: settled.map((s) => ({
          tenantId,
          campaignId: options.campaignId!,
          customerProfileId: s.customerProfileId,
          channel: "PUSH" as const,
          status: "FAILED" as const,
          error: `not sent: ${s.reason}`,
        })),
      });
    }

    devices += counts.devices;
    clients += counts.clients;
    for (const reason of Object.keys(skipped) as MarketingSkip[]) skipped[reason] += counts.skipped[reason];
    if (run.onBatch) await run.onBatch(counts);
    if (failure) throw failure;
  }

  return { devices, clients, skipped, finished: true };
}

/** Clients this campaign has already settled — sent to, or left out for good — whom a resumed send passes over. */
export async function settledForCampaign(tenantId: string, campaignId: string): Promise<Set<string>> {
  const rows = await rawDb.notificationDelivery.findMany({ where: { tenantId, campaignId }, select: { customerProfileId: true } });
  return new Set(rows.map((r) => r.customerProfileId));
}

/**
 * A service message: an order, a refund, a redemption. No consent check, no
 * quiet hours, no cap — the client caused it and is waiting for it.
 */
export async function sendServiceMessage(userId: string, message: PushMessage): Promise<void> {
  await notifyClientQuietly(userId, message);
}
