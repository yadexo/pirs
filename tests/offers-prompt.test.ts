/**
 * Who is asked the offers question ("Never miss a discount: send me offers and discounts") after turning
 * notifications on (lib/offers-prompt.ts, components/client-app/push.tsx).
 *
 * Only a client who never decided. A "no" from Settings is an answer and is
 * never asked over; "Not now" is not an answer and only waits 30 days.
 * Turning notifications on never sets consent itself (review N-2).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { OFFERS_SNOOZE_MS, shouldAskOffers } from "@/lib/offers-prompt";
import nl from "@/messages/nl.json";
import en from "@/messages/en.json";

const now = new Date("2026-12-02T12:00:00Z");
const undecided = { marketingConsent: false, marketingConsentChosenAt: null, offersPromptSnoozedUntil: null };

describe("who is asked about offers", () => {
  it("asks a client who has never decided", () => {
    expect(shouldAskOffers(undecided, now)).toBe(true);
  });

  it("does not ask a client who already gets offers, or who said no in Settings", () => {
    expect(shouldAskOffers({ ...undecided, marketingConsent: true }, now)).toBe(false);
    expect(shouldAskOffers({ ...undecided, marketingConsentChosenAt: new Date("2026-11-01T00:00:00Z") }, now)).toBe(false);
  });

  it("waits 30 days after Not now, then asks again", () => {
    expect(OFFERS_SNOOZE_MS).toBe(30 * 24 * 60 * 60 * 1000);
    const until = new Date(now.getTime() + OFFERS_SNOOZE_MS);
    expect(shouldAskOffers({ ...undecided, offersPromptSnoozedUntil: until }, now)).toBe(false);
    expect(shouldAskOffers({ ...undecided, offersPromptSnoozedUntil: until }, new Date(until.getTime() - 1))).toBe(false);
    expect(shouldAskOffers({ ...undecided, offersPromptSnoozedUntil: until }, until)).toBe(true);
  });

  it("asks nobody it cannot find", () => {
    expect(shouldAskOffers(null, now)).toBe(false);
  });
});

describe("the question in the app", () => {
  const push = readFileSync("components/client-app/push.tsx", "utf8");

  it("comes after notifications are on, from Home and from Settings", () => {
    expect(push).toMatch(/result === "on" && history\.offersAsk\) setAskOffers\(true\)/);
    expect(push).toMatch(/result === "on" && offersAsk && !asked\) setAskOffers\(true\)/);
    expect(push).toMatch(/clientAnswerOffersPromptAction\(merchantSlug, choice\)/);
  });

  it("is no longer a box on the notifications prompt, and turning notifications on sends nothing about offers", () => {
    expect(push).not.toMatch(/type="checkbox"/);
    expect(push).not.toMatch(/offers: true/);
    expect(push).toMatch(/post\("subscribe", \{ endpoint: json\.endpoint, keys: json\.keys, surface \}\)/);
  });

  it("has Yes as the primary button and a smaller Not now", () => {
    expect(push).toMatch(/<Button variant="primary" disabled=\{busy\} onClick=\{\(\) => void answer\("yes"\)\}>/);
    expect(push).toMatch(/className="ca-offers-notnow" disabled=\{busy\} onClick=\{\(\) => void answer\("not-now"\)\}>/);
  });

  it("keeps a Yes given inside the preferences sheet from being saved over", () => {
    const profile = readFileSync("app/app/[merchantSlug]/profile/profile-view.tsx", "utf8");
    expect(profile).toMatch(/onOffersYes=\{\(\) => setState\(\(s\) => \(\{ \.\.\.s, marketingConsent: true \}\)\)\}/);
  });

  it("is written in Dutch and English", () => {
    for (const messages of [nl, en]) {
      const n = messages.clientApp.notifications as unknown as Record<string, string>;
      for (const key of ["offersTitle", "offersBody", "offersYes", "offersNotNow"]) expect(n[key], key).toBeTruthy();
      expect(n.offersBody).toContain("{name}");
    }
  });
});

/**
 * One wording for the marketing choice, wherever it is made: the question
 * after notifications go on, and the Settings switch it can be changed with.
 */
describe("the wording of the offers choice", () => {
  const push = readFileSync("components/client-app/push.tsx", "utf8");
  const profile = readFileSync("app/app/[merchantSlug]/profile/profile-view.tsx", "utf8");

  it("asks in so many words, in English and Dutch", () => {
    expect(en.clientApp.notifications.offersTitle).toBe("Never miss a discount: send me offers and discounts");
    expect(nl.clientApp.notifications.offersTitle).toBe("Mis nooit een korting: stuur me aanbiedingen en kortingen");
  });

  it("names the Settings switch the same way, and the line above it points at it", () => {
    expect(en.clientApp.profile.offersAndPromotions).toBe("Offers and discounts");
    expect(nl.clientApp.profile.offersAndPromotions).toBe("Aanbiedingen en kortingen");
    for (const key of ["settingsOn", "settingsOnNoBookings"] as const) {
      expect(en.clientApp.notifications[key], key).toContain('Turning off "Offers and discounts" below keeps the rest.');
      expect(nl.clientApp.notifications[key], key).toContain('"Aanbiedingen en kortingen"');
    }
    expect(profile).toMatch(/\["marketingConsent", t\("offersAndPromotions"\)\]/);
  });

  it("leaves no old wording behind, for clients or for the clinic", () => {
    for (const [lang, messages] of [["en", en], ["nl", nl]] as const) {
      const all = JSON.stringify(messages);
      for (const old of ["Also send me offers", "Offers and promotions", "offers and news", "Ook aanbiedingen en kortingen ontvangen", "Aanbiedingen en promoties", "aanbiedingen en nieuws"]) {
        expect(all, `${lang}: ${old}`).not.toContain(old);
      }
    }
  });

  it("shows the question as a title with buttons, nothing ticked in advance", () => {
    expect(push.match(/t\("offersTitle"\)/g)?.length).toBeGreaterThanOrEqual(2);
    const question = push.slice(push.indexOf("function OffersQuestion"), push.indexOf("function OffersQuestion") + 3000);
    expect(question).not.toMatch(/checked|type="checkbox"/i);
  });
});
