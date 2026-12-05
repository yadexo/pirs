import "server-only";
import { rawDb } from "@/lib/db";
import {
  logMarketingSkip,
  marketingAudienceForSend,
  marketingWindowFor,
  sendMarketingCampaign,
  settledForCampaign,
  type CampaignSendResult,
} from "@/lib/marketing";
import { formatWindowTime, isWithinWindow } from "@/lib/marketing-window";

/**
 * Sending one stored campaign, wherever it was created from.
 *
 * The offer form, the notifications settings and the cron job all end up
 * here, so there is one path to the push service and one set of rules in
 * front of it — the gate in lib/marketing.ts. A second sender would be a
 * second place for consent and quiet hours to be forgotten.
 */

export interface CampaignSendOutcome {
  devices: number;
  clients: number;
  /** Set when the campaign was dropped instead of sent, with the reason. */
  cancelled: "offer-inactive" | "offer-ended" | null;
  /**
   * False when the run stopped before everyone was reached: out of time, or
   * the sending hours closed. The campaign stays SENDING and the marketing
   * cron resumes it.
   */
  finished: boolean;
}

/**
 * How long one call spends sending before it stops and leaves the rest to
 * the next marketing run. Under the 30 seconds the external scheduler waits
 * for an answer and well inside the function time limit, so a send is not
 * cut off partway (docs/security/review-2026-12.md, J-1, J-2).
 */
export const CAMPAIGN_SEND_BUDGET_MS = 25_000;

/**
 * A campaign SENDING this long without a batch finishing belongs to a run
 * that is gone, so the marketing cron takes it over. Every batch stamps
 * updatedAt, and a batch takes seconds.
 */
export const SENDING_ABANDONED_MS = 15 * 60 * 1000;

/**
 * The updatedAt that marks a SENDING campaign as nobody's, so the next
 * marketing run resumes it at once instead of waiting out SENDING_ABANDONED_MS.
 */
export function resumableAfter(now: Date): Date {
  return new Date(now.getTime() - SENDING_ABANDONED_MS - 1000);
}

/**
 * Why the clients who didn't get it didn't get it, in the clinic's words.
 * "0 devices" on its own is the kind of answer that costs someone an evening.
 */
export function describeOutcome(counts: { "no-consent": number; "already-today": number; "quiet-hours": number; "no-devices": number }): string | null {
  const parts: string[] = [];
  const clients = (n: number) => `${n} ${n === 1 ? "client" : "clients"}`;
  if (counts["no-consent"] > 0) parts.push(`${clients(counts["no-consent"])}: offers and promotions off`);
  if (counts["already-today"] > 0) parts.push(`${clients(counts["already-today"])}: daily limit reached`);
  if (counts["quiet-hours"] > 0) parts.push(`${clients(counts["quiet-hours"])}: outside your sending hours`);
  if (counts["no-devices"] > 0) parts.push(`${clients(counts["no-devices"])}: no notifications turned on`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** The link a notification opens: the offer's product, or the shop. */
export function campaignPath(productId: string | null): string {
  return productId ? `/shop?product=${encodeURIComponent(productId)}` : "/shop";
}

/**
 * An offer's notification is only worth sending while the offer is worth
 * having. A clinic that switches an offer off, or lets it end, should not
 * have yesterday's plan arrive on its clients' phones tomorrow.
 */
export function promotionStillWorthAnnouncing(
  promotion: { active: boolean; endAt: Date } | null,
  now: Date,
): { ok: true } | { ok: false; reason: "offer-inactive" | "offer-ended" } {
  if (!promotion) return { ok: true }; // not about an offer at all
  if (!promotion.active) return { ok: false, reason: "offer-inactive" };
  if (promotion.endAt.getTime() <= now.getTime()) return { ok: false, reason: "offer-ended" };
  return { ok: true };
}

/**
 * Sends a campaign that is already stored, and records what happened to it.
 * Returns the devices reached, or the reason it was cancelled instead.
 */
export async function sendCampaignNow(
  campaignId: string,
  now: Date = new Date(),
  stopAt: number = Date.now() + CAMPAIGN_SEND_BUDGET_MS,
): Promise<CampaignSendOutcome> {
  const campaign = await rawDb.notificationCampaign.findUniqueOrThrow({
    where: { id: campaignId },
    select: {
      id: true,
      tenantId: true,
      subject: true,
      body: true,
      customerProfileId: true,
      ignoreDailyLimit: true,
      productId: true,
      promotion: { select: { active: true, endAt: true } },
      tenant: { select: { slug: true, name: true, branding: { select: { businessName: true } } } },
    },
  });

  const worth = promotionStillWorthAnnouncing(campaign.promotion, now);
  if (!worth.ok) {
    logMarketingSkip(`cancelled (${worth.reason})`, { clinic: campaign.tenantId, client: campaign.customerProfileId, campaign: campaign.id });
    await rawDb.notificationCampaign.updateMany({
      where: { id: campaign.id },
      data: {
        status: "CANCELLED",
        outcomeNote: worth.reason === "offer-ended" ? "Cancelled: the offer had ended by send time" : "Cancelled: the offer was not active at send time",
      },
    });
    return { devices: 0, clients: 0, cancelled: worth.reason, finished: true };
  }

  // A resumed campaign can find the hours closed. It waits for them, still
  // SENDING, rather than marking everyone left as skipped.
  const window = await marketingWindowFor(campaign.tenantId);
  if (!isWithinWindow(now, window)) {
    await rawDb.notificationCampaign.updateMany({
      where: { id: campaign.id, status: "SENDING" },
      data: { outcomeNote: `Paused until ${formatWindowTime(window.startMinutes)} — outside your sending hours`, updatedAt: resumableAfter(now) },
    });
    return { devices: 0, clients: 0, cancelled: null, finished: false };
  }

  const clinicName = campaign.tenant.branding?.businessName ?? campaign.tenant.name;

  // Everyone this campaign has not yet settled: on a first run, the whole
  // audience; on a resumed one, whoever the stopped run did not reach.
  const settled = await settledForCampaign(campaign.tenantId, campaign.id);
  const audience = await marketingAudienceForSend(campaign.tenantId, campaign.customerProfileId, campaign.id);
  const targets = audience.filter((t) => !settled.has(t.customerProfileId));
  const result = await sendMarketingCampaign(campaign.tenantId, targets, {
    tenantId: campaign.tenantId,
    campaignId: campaign.id,
    now,
    // A notification addressed to one client about their own offer is not a
    // mailshot, so it doesn't spend the clinic's daily allowance for them.
    // A message addressed to one client is about their own thing, and a
    // clinic can mark one message as worth reaching everyone. Either way the
    // client's consent and the sending hours still decide.
    exemptFromDailyCap: Boolean(campaign.customerProfileId) || campaign.ignoreDailyLimit,
    message: {
      title: campaign.subject?.trim() || clinicName,
      body: campaign.body,
      // Clinic-relative. lib/web-push.ts adds each device's own prefix, which
      // differs between the clinic's domain and the shared client host.
      url: campaignPath(campaign.productId),
      icon: "/app-icon/192.png",
    },
  }, { stopAt, onBatch: (batch) => addToCampaign(campaign.id, batch) });

  if (!result.finished) {
    // Out of time. Still SENDING, and marked as nobody's so the next
    // marketing run picks it up straight away.
    await rawDb.notificationCampaign.updateMany({ where: { id: campaign.id, status: "SENDING" }, data: { updatedAt: resumableAfter(now) } });
    return { devices: result.devices, clients: result.clients, cancelled: null, finished: false };
  }

  // The counts were added batch by batch, across every run this took.
  const totals = await rawDb.notificationCampaign.findUniqueOrThrow({
    where: { id: campaign.id },
    select: { skippedNoConsent: true, skippedDailyCap: true, skippedOutsideHours: true, skippedNoDevices: true },
  });
  await rawDb.notificationCampaign.updateMany({
    where: { id: campaign.id },
    data: {
      status: "SENT",
      sentAt: now,
      outcomeNote: describeOutcome({
        "no-consent": totals.skippedNoConsent,
        "already-today": totals.skippedDailyCap,
        "quiet-hours": totals.skippedOutsideHours,
        "no-devices": totals.skippedNoDevices,
      }),
    },
  });

  return { devices: result.devices, clients: result.clients, cancelled: null, finished: true };
}

/**
 * One batch's counts, added to the campaign as soon as the batch is done, so
 * a run that is cut off has still recorded what it sent. Kept per reason, so
 * the dashboard can say why rather than showing a bare zero. Also stamps
 * updatedAt: a campaign whose batches keep finishing is not abandoned.
 */
async function addToCampaign(campaignId: string, batch: CampaignSendResult): Promise<void> {
  await rawDb.notificationCampaign.updateMany({
    where: { id: campaignId },
    data: {
      devicesReached: { increment: batch.devices },
      skippedNoConsent: { increment: batch.skipped["no-consent"] },
      skippedDailyCap: { increment: batch.skipped["already-today"] },
      // Clients left out for the hours are tried again, so not counted here.
      skippedNoDevices: { increment: batch.skipped["no-devices"] },
      updatedAt: new Date(),
    },
  });
}
