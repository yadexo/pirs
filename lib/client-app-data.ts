import "server-only";
import type { TenantDb } from "@/lib/tenant-db";
import { shouldAskOffers } from "@/lib/offers-prompt";

/**
 * Read models for the client app. Everything here is scoped to one merchant
 * and one client — no surface reads another client's data, and nothing is
 * hardcoded per clinic.
 */

export interface ClientSummary {
  firstName: string;
  lastName: string;
  phone: string | null;
  /** Day and month of a birthday the client gave; the year is theirs to skip. */
  birthdayDay: number | null;
  birthdayMonth: number | null;
  birthdayYear: number | null;
  joinedDaysAgo: number;
  loyaltyPoints: number;
  cashBalanceCents: number;
  isMember: boolean;
  membershipPlanName: string | null;
  membershipPriceCents: number | null;
  membershipNextBillingAt: string | null;
  emailConsent: boolean;
  smsConsent: boolean;
  pushConsent: boolean;
  marketingConsent: boolean;
  /** Ask about offers once notifications are turned on here (lib/offers-prompt.ts). */
  offersAsk: boolean;
}

export interface RedeemableItemRow {
  id: string;
  name: string;
  status: "AVAILABLE" | "REDEEMED" | "VOIDED" | "EXPIRED";
  code: string;
  token: string;
  purchasedAt: string;
  redeemedAt: string | null;
  expiresAt: string | null;
  /**
   * The clinic's own booking page for this treatment, when it has one. Null
   * for a product, a gift card, or a treatment the clinic has not set a link
   * for — then the item is collected at the desk and no Book button is shown.
   */
  bookingUrl: string | null;
}

/**
 * What this client has bought and can still collect, available first.
 * The token comes with it because the app draws the QR from it; the route
 * is the client's own, so it only ever carries their own codes.
 */
export async function getRedeemableItems(db: TenantDb, customerProfileId: string): Promise<RedeemableItemRow[]> {
  const rows = await db.redeemableItem.findMany({
    where: { customerProfileId },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 60,
    select: {
      id: true,
      name: true,
      status: true,
      code: true,
      token: true,
      createdAt: true,
      redeemedAt: true,
      expiresAt: true,
      // Through the line it was sold on, so a treatment renamed since still
      // points at the right booking page.
      orderItem: { select: { service: { select: { schedulingUrl: true } } } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    status: r.status,
    code: r.code,
    token: r.token,
    purchasedAt: r.createdAt.toISOString(),
    redeemedAt: r.redeemedAt?.toISOString() ?? null,
    expiresAt: r.expiresAt?.toISOString() ?? null,
    bookingUrl: r.orderItem?.service?.schedulingUrl || null,
  }));
}

export async function getClientSummary(db: TenantDb, customerProfileId: string): Promise<ClientSummary | null> {
  const profile = await db.customerProfile.findFirst({
    where: { id: customerProfileId },
    include: {
      memberships: {
        where: { status: { in: ["ACTIVE", "TRIAL"] } },
        include: { membershipPlan: { select: { name: true, priceCents: true } } },
        take: 1,
      },
    },
  });
  if (!profile) return null;

  const membership = profile.memberships[0] ?? null;
  const joinedDaysAgo = Math.max(0, Math.floor((Date.now() - profile.createdAt.getTime()) / 86_400_000));

  return {
    firstName: profile.firstName,
    lastName: profile.lastName,
    phone: profile.phone,
    // Read back in UTC, the way it was written, so a timezone can't shift
    // someone's birthday to the day before.
    birthdayDay: profile.dateOfBirth?.getUTCDate() ?? null,
    birthdayMonth: profile.dateOfBirth ? profile.dateOfBirth.getUTCMonth() + 1 : null,
    // 1904 is the placeholder used when the client gave no year.
    birthdayYear: profile.dateOfBirth && profile.dateOfBirth.getUTCFullYear() !== 1904 ? profile.dateOfBirth.getUTCFullYear() : null,
    joinedDaysAgo,
    loyaltyPoints: profile.loyaltyPointsBalance,
    cashBalanceCents: profile.accountCreditBalanceCents,
    isMember: !!membership,
    membershipPlanName: membership?.membershipPlan.name ?? null,
    membershipPriceCents: membership?.membershipPlan.priceCents ?? null,
    membershipNextBillingAt: membership?.nextBillingAt?.toISOString() ?? null,
    emailConsent: profile.emailConsent,
    smsConsent: profile.smsConsent,
    pushConsent: profile.pushConsent,
    marketingConsent: profile.marketingConsent,
    offersAsk: shouldAskOffers(profile, new Date()),
  };
}

export type EarnRuleKey = "referral" | "purchase" | "visit" | "review" | "birthday";

export interface RewardsData {
  rewards: { id: string; name: string; description: string | null; pointsCost: number }[];
  /**
   * The "earn faster" rows, as data: the app words them in the client's
   * language. `points` is what one referral, visit, review or birthday is
   * worth, or for a purchase what each whole unit of the currency earns.
   * `url` is where a row sends the client (e.g. the clinic's Google review page).
   */
  earnRules: { key: EarnRuleKey; points: number; url?: string }[];
}

export async function getRewardsData(db: TenantDb): Promise<RewardsData> {
  const [rewards, programme, settings] = await Promise.all([
    db.loyaltyReward.findMany({ where: { active: true }, orderBy: { pointsCost: "asc" } }),
    db.loyaltyProgramme.findFirst({ where: {} }),
    db.tenantSettings.findFirst({ where: {}, select: { googleReviewUrl: true } }),
  ]);

  // "Need more points?" rows are driven by the loyalty rules the merchant
  // configured — a rule worth zero points is not shown.
  const earnRules: RewardsData["earnRules"] = [];
  if (programme?.active) {
    if (programme.referralPoints > 0) earnRules.push({ key: "referral", points: programme.referralPoints });
    if (programme.pointsPerCents > 0) earnRules.push({ key: "purchase", points: Math.round(programme.pointsPerCents * 100) });
    if (programme.pointsPerVisit > 0) earnRules.push({ key: "visit", points: programme.pointsPerVisit });
    if (programme.reviewPoints > 0 && settings?.googleReviewUrl) earnRules.push({ key: "review", points: programme.reviewPoints, url: settings.googleReviewUrl });
    if (programme.birthdayPoints > 0) earnRules.push({ key: "birthday", points: programme.birthdayPoints });
  }

  return {
    rewards: rewards.map((r) => ({ id: r.id, name: r.name, description: r.description, pointsCost: r.pointsCost })),
    earnRules,
  };
}

export interface BalanceChange {
  id: string;
  kind: "credit" | "points";
  /** Signed: negative is leaving the client's balance. */
  amount: number;
  /** What the clinic said when they did it. */
  reason: string | null;
  /** What happened, from the client's side: the app words it ("Credit added", "Punten verlopen"). */
  event: "added" | "removed" | "expired" | "membership";
  at: string;
}

/**
 * The changes to a client's balances that somebody at the clinic decided.
 *
 * Deliberately not every movement: points earned and credit spent are already
 * on the orders that caused them, and repeating those here would bury the
 * ones worth explaining. What is left is what a client would otherwise have
 * no account of — a balance that moved because the clinic moved it.
 */
export async function getBalanceHistory(db: TenantDb, customerProfileId: string): Promise<BalanceChange[]> {
  const [credit, points] = await Promise.all([
    db.accountCreditTransaction.findMany({
      where: { customerProfileId, type: { in: ["MANUAL_ADJUSTMENT", "MEMBERSHIP_GRANT", "REFUND", "EXPIRED"] } },
      orderBy: { createdAt: "desc" },
      take: 25,
      select: { id: true, amountCents: true, reason: true, type: true, createdAt: true },
    }),
    db.loyaltyTransaction.findMany({
      where: { customerProfileId, type: { in: ["MANUAL_ADJUSTMENT", "EXPIRED"] } },
      orderBy: { createdAt: "desc" },
      take: 25,
      select: { id: true, points: true, reason: true, type: true, createdAt: true },
    }),
  ]);

  const event = (amount: number, type: string): BalanceChange["event"] =>
    type === "EXPIRED" ? "expired" : type === "MEMBERSHIP_GRANT" ? "membership" : amount >= 0 ? "added" : "removed";

  const rows: BalanceChange[] = [
    ...credit.map((c) => ({
      id: `credit-${c.id}`,
      kind: "credit" as const,
      amount: c.amountCents,
      reason: c.reason,
      event: event(c.amountCents, c.type),
      at: c.createdAt.toISOString(),
    })),
    ...points.map((p) => ({
      id: `points-${p.id}`,
      kind: "points" as const,
      amount: p.points,
      reason: p.reason,
      event: event(p.points, p.type),
      at: p.createdAt.toISOString(),
    })),
  ];

  return rows.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
}

/**
 * The client's appointments for their profile — none when the clinic does not
 * use the app's own booking. They are kept, not deleted: switching booking
 * back on shows them again.
 */
export async function getClientAppointments(db: TenantDb, customerProfileId: string, inAppBookings: boolean) {
  if (!inAppBookings) return [];
  return db.appointment.findMany({
    where: { customerProfileId },
    orderBy: { startAt: "desc" },
    take: 20,
    include: { service: { select: { id: true, name: true, durationMinutes: true } }, location: { select: { name: true } } },
  });
}
