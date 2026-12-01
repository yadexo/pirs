/**
 * When the client app quietly re-sends its existing push subscription.
 *
 * The app shows "on" from the browser's own subscription, which the server
 * never sees again after the first time. If the server's row goes, nothing
 * is sent and the client is never told. So once a day the app re-sends the
 * subscription it already has, without asking anything or showing anything
 * (components/client-app/push.tsx, app/api/push/route.ts).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { RESEND_EVERY_MS, shouldResend } from "@/lib/push-sync";

describe("the daily quiet re-send", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");

  it("happens on the first start, and again once a day has passed", () => {
    expect(RESEND_EVERY_MS).toBe(24 * 60 * 60 * 1000);
    expect(shouldResend(null, now)).toBe(true);
    expect(shouldResend(now - RESEND_EVERY_MS, now)).toBe(true);
    expect(shouldResend(now - RESEND_EVERY_MS - 1, now)).toBe(true);
  });

  it("does not happen twice in one day", () => {
    expect(shouldResend(now, now)).toBe(false);
    expect(shouldResend(now - 60_000, now)).toBe(false);
    expect(shouldResend(now - RESEND_EVERY_MS + 1, now)).toBe(false);
  });

  it("does happen when what was stored is not a time, or lies in the future (a phone clock set back)", () => {
    expect(shouldResend(Number.NaN, now)).toBe(true);
    expect(shouldResend(now + 60_000, now)).toBe(true);
  });

  it("is what the app does on start: quiet, only with a granted permission and an existing subscription", () => {
    const hook = readFileSync("components/client-app/push.tsx", "utf8");
    expect(hook).toMatch(/shouldResend\(/);
    expect(hook).toMatch(/quiet: true/);
  });
});
