import "server-only";
import { rawDb } from "@/lib/db";
import { birthdayMinutes, formatWindowTime, isWithinWindow, localDayAndMonth, localYear, minutesOfDay, windowFrom } from "@/lib/marketing-window";
import { logMarketingSkip, marketingWindowFor, sendMarketingTo, windowText } from "@/lib/marketing";
import { CAMPAIGN_SEND_BUDGET_MS, SENDING_ABANDONED_MS, sendCampaignNow } from "@/lib/campaign-send";
import { reportCaught } from "@/lib/observability";

/**
 * The scheduled half of marketing: campaigns whose time has come, and today's
 * birthdays.
 *
 * Written for a scheduler that calls it every few minutes and sometimes twice
 * at once. Nothing here assumes it is the only run:
 *
 * - A campaign is claimed with a conditional update from SCHEDULED to SENDING.
 *   Two runs race, one wins, the loser sees no rows and moves on.
 * - A birthday greeting is guarded by a unique row per client per year, so the
 *   second attempt fails on the constraint instead of sending twice.
 * - Anything due during the quiet hours is left alone until 09:00 rather than
 *   being sent late at night.
 */

export interface MarketingRunResult extends Record<string, number | string> {
  campaigns: number;
  campaignDevices: number;
  /** Campaigns taken over from a run that stopped or was cut off. */
  campaignsResumed: number;
  /** Campaigns this run left SENDING for the next one: out of time, or the hours closed. */
  campaignsUnfinished: number;
  birthdays: number;
  birthdayDevices: number;
  heldForQuietHours: number;
}

/**
 * How far back to look. Generous on purpose: a message now keeps the time it
 * was created, so one made just after a narrow window closed waits for the
 * next opening — and a scheduler outage on top of that should not lose it.
 */
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

const CAMPAIGN_FIELDS = { id: true, tenantId: true, marketing: true, customerProfileId: true } as const;

async function sendDueCampaigns(now: Date): Promise<{ campaigns: number; devices: number; held: number; resumed: number; unfinished: number }> {
  // One budget for the whole run, however many campaigns are due: the
  // birthdays still have to fit after them.
  const stopAt = Date.now() + CAMPAIGN_SEND_BUDGET_MS;

  /**
   * Campaigns a run started and did not finish: it ran out of time and said
   * so (resumableAfter), or it was killed and its batches stopped stamping
   * updatedAt. They used to stay SENDING for ever
   * (docs/security/review-2026-12.md, J-1). Resumed first, oldest first.
   */
  const stuck = await rawDb.notificationCampaign.findMany({
    where: { status: "SENDING", channel: "PUSH", updatedAt: { lt: new Date(now.getTime() - SENDING_ABANDONED_MS) } },
    select: CAMPAIGN_FIELDS,
    orderBy: { updatedAt: "asc" },
    take: 50,
  });

  let campaigns = 0;
  let devices = 0;
  let held = 0;
  let resumed = 0;
  let unfinished = 0;

  for (const campaign of stuck) {
    if (Date.now() >= stopAt) break;
    if (campaign.marketing && !isWithinWindow(now, await marketingWindowFor(campaign.tenantId))) {
      held += 1;
      continue;
    }
    // Take it over. Only one run can, and never from a run still sending:
    // its batches keep updatedAt fresh.
    const claimed = await rawDb.notificationCampaign.updateMany({
      where: { id: campaign.id, status: "SENDING", updatedAt: { lt: new Date(now.getTime() - SENDING_ABANDONED_MS) } },
      data: { updatedAt: new Date() },
    });
    if (claimed.count === 0) continue;
    resumed += 1;
    try {
      const result = await sendCampaignNow(campaign.id, now, stopAt);
      devices += result.devices;
      if (result.cancelled) continue;
      if (result.finished) campaigns += 1;
      else unfinished += 1;
    } catch (err) {
      // Left SENDING: it is resumed again once its claim goes stale.
      await reportCaught(err, "cron:marketing:resume", { campaign: campaign.id, clinic: campaign.tenantId });
    }
  }

  const due = await rawDb.notificationCampaign.findMany({
    where: {
      status: "SCHEDULED",
      channel: "PUSH",
      scheduledAt: { lte: now, gte: new Date(now.getTime() - LOOKBACK_MS) },
    },
    select: CAMPAIGN_FIELDS,
    orderBy: { scheduledAt: "asc" },
    take: 50,
  });

  for (const campaign of due) {
    if (Date.now() >= stopAt) break;
    // Marketing waits for the clinic's own sending window; a service
    // campaign does not.
    if (campaign.marketing && !isWithinWindow(now, await marketingWindowFor(campaign.tenantId))) {
      const window = await marketingWindowFor(campaign.tenantId);
      logMarketingSkip("held for sending hours", { clinic: campaign.tenantId, client: campaign.customerProfileId, campaign: campaign.id, window: windowText(window) });
      // Say so on the campaign itself: a clinic watching a scheduled message
      // sit there deserves to know it is waiting, not broken.
      await rawDb.notificationCampaign.updateMany({
        where: { id: campaign.id, status: "SCHEDULED" },
        data: { outcomeNote: `Waiting until ${formatWindowTime(window.startMinutes)} — outside your sending hours` },
      });
      held += 1;
      continue;
    }

    // Claim it. Only one run can move it out of SCHEDULED.
    const claimed = await rawDb.notificationCampaign.updateMany({
      where: { id: campaign.id, status: "SCHEDULED" },
      data: { status: "SENDING" },
    });
    if (claimed.count === 0) continue;

    try {
      // One sender for every path — it also drops the notification when the
      // offer it announces has been switched off or has ended.
      const result = await sendCampaignNow(campaign.id, now, stopAt);
      devices += result.devices;
      if (result.cancelled) continue;
      if (result.finished) campaigns += 1;
      else unfinished += 1;
    } catch (err) {
      // Put it back so the next run tries again rather than losing it. Who
      // was already sent it has a delivery row, so they are passed over.
      await rawDb.notificationCampaign.updateMany({ where: { id: campaign.id, status: "SENDING" }, data: { status: "SCHEDULED" } });
      await reportCaught(err, "cron:marketing:campaign", { campaign: campaign.id, clinic: campaign.tenantId });
    }
  }

  return { campaigns, devices, held, resumed, unfinished };
}

async function sendBirthdayGreetings(now: Date): Promise<{ greetings: number; devices: number; held: number }> {
  const clinics = await rawDb.tenantSettings.findMany({
    where: { birthdayMessageEnabled: true },
    select: {
      tenantId: true,
      birthdayMessage: true,
      birthdayDiscountPercent: true,
      birthdayDiscountDays: true,
      marketingWindowStartMinutes: true,
      marketingWindowEndMinutes: true,
      tenant: { select: { slug: true, name: true, status: true, branding: { select: { businessName: true, timeZone: true } } } },
    },
  });

  let greetings = 0;
  let devices = 0;
  let held = 0;

  for (const clinic of clinics) {
    if (clinic.tenant.status !== "ACTIVE") continue;

    // A greeting goes out in the morning, in this clinic's timezone — nine
    // o'clock, or when the clinic's window opens if that is later. A clinic
    // that switched on 24/7 for its offers does not thereby wish anyone a
    // happy birthday at midnight.
    const window = windowFrom(clinic, clinic.tenant.branding?.timeZone);
    if (!isWithinWindow(now, window) || minutesOfDay(now, window.timeZone) < birthdayMinutes(window)) {
      held += 1;
      continue;
    }
    const { day, month } = localDayAndMonth(now, window.timeZone);
    const year = localYear(now, window.timeZone);

    // Postgres can't index "same day and month", so the day is matched here.
    // Clinics have thousands of clients, not millions; this stays cheap.
    const withBirthdays = await rawDb.customerProfile.findMany({
      where: {
        tenantId: clinic.tenantId,
        dateOfBirth: { not: null },
        marketingConsent: true,
        user: { status: "ACTIVE", pushSubscriptions: { some: {} } },
        birthdayGreetings: { none: { year } },
      },
      select: { id: true, userId: true, firstName: true, marketingConsent: true, dateOfBirth: true },
      take: 2000,
    });

    const clinicName = clinic.tenant.branding?.businessName ?? clinic.tenant.name;

    for (const client of withBirthdays) {
      const dob = client.dateOfBirth!;
      // Stored as a date with no meaningful time; read it in UTC so a clinic
      // in any timezone sees the day the client typed.
      if (dob.getUTCDate() !== day || dob.getUTCMonth() + 1 !== month) continue;

      // The unique row is the once-a-year guarantee. Written first: if the
      // push then fails, the client gets no message this year rather than one
      // every five minutes until it succeeds.
      let promotionId: string | null = null;
      try {
        if (clinic.birthdayDiscountPercent > 0) {
          const endAt = new Date(now.getTime() + Math.max(1, clinic.birthdayDiscountDays) * 24 * 60 * 60 * 1000);
          const promotion = await rawDb.promotion.create({
            data: {
              tenantId: clinic.tenantId,
              title: `Happy birthday, ${client.firstName}`,
              startAt: now,
              endAt,
              discountType: "PERCENT",
              discountValue: clinic.birthdayDiscountPercent,
              autoApply: true,
              customerProfileId: client.id,
              perCustomerLimit: 1,
              appOnly: true,
            },
            select: { id: true },
          });
          promotionId = promotion.id;
        }

        await rawDb.birthdayGreeting.create({
          data: { tenantId: clinic.tenantId, customerProfileId: client.id, year, promotionId },
        });
      } catch {
        // Unique violation: another run got there first this year.
        logMarketingSkip("birthday already greeted this year", { clinic: clinic.tenantId, client: client.id, year });
        continue;
      }

      const body =
        clinic.birthdayMessage?.trim() ||
        (clinic.birthdayDiscountPercent > 0
          ? `Happy birthday! Here's ${clinic.birthdayDiscountPercent}% off from us.`
          : "Happy birthday from all of us!");

      const outcome = await sendMarketingTo(
        { customerProfileId: client.id, userId: client.userId, marketingConsent: client.marketingConsent },
        {
          tenantId: clinic.tenantId,
          now,
          // Already read for this clinic; no need to fetch it per client.
          window,
          // Their birthday shouldn't be swallowed by the day's general cap.
          exemptFromDailyCap: true,
          message: {
            title: clinicName,
            body,
            // Inside the clinic's app, like every push message: deliver()
            // adds the clinic's own prefix per device (lib/push-base-path.ts).
            url: "/shop",
            icon: "/app-icon/192.png",
          },
        },
      );

      greetings += 1;
      devices += outcome.sent;
    }
  }

  return { greetings, devices, held };
}

/**
 * Everything the scheduler runs. Safe to call every five minutes, twice at
 * once, or once a day after an outage.
 */
export async function runMarketing(now: Date = new Date()): Promise<MarketingRunResult> {
  const campaigns = await sendDueCampaigns(now);
  const birthdays = await sendBirthdayGreetings(now);

  return {
    campaigns: campaigns.campaigns,
    campaignDevices: campaigns.devices,
    campaignsResumed: campaigns.resumed,
    campaignsUnfinished: campaigns.unfinished,
    birthdays: birthdays.greetings,
    birthdayDevices: birthdays.devices,
    heldForQuietHours: campaigns.held + birthdays.held,
  };
}
