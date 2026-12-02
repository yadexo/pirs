/**
 * The offers question asked right after a client turns notifications on
 * (components/client-app/push.tsx, tests/offers-prompt.test.ts).
 *
 * Turning notifications on is consent to notifications and to nothing else
 * (docs/security/review-2026-11.md, N-2). Offers are asked for separately,
 * afterwards, and only a "Yes" writes consent. Pure, so it can be tested
 * without a database.
 */

/** How long "Not now" keeps the question away. */
export const OFFERS_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

export interface OffersPromptProfile {
  marketingConsent: boolean;
  marketingConsentChosenAt: Date | null;
  offersPromptSnoozedUntil: Date | null;
}

/**
 * Whether to ask. Only a client who has never decided: one who already gets
 * offers has nothing to answer, and one who switched them off in Settings
 * gave their answer, which is never asked over. "Not now" is not an answer,
 * so it only waits.
 */
export function shouldAskOffers(profile: OffersPromptProfile | null, now: Date): boolean {
  if (!profile || profile.marketingConsent || profile.marketingConsentChosenAt) return false;
  return !profile.offersPromptSnoozedUntil || profile.offersPromptSnoozedUntil.getTime() <= now.getTime();
}
