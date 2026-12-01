/**
 * Keeping the server's copy of a device's push subscription in step with the
 * browser's (tests/push-sync.test.ts).
 *
 * The client app shows "on" from the subscription the browser holds, and the
 * server only ever heard about it once, when notifications were turned on. A
 * row lost on the server since — a domain move, a pruned device, anything —
 * meant nothing was sent while the app still said "on". So once a day the app
 * quietly re-sends the subscription it already has. Pure, so it can be tested
 * without a browser.
 */

export const RESEND_EVERY_MS = 24 * 60 * 60 * 1000;

/** Per origin, which is per installed app: localStorage is kept per origin. */
export const RESENT_AT_KEY = "push.resentAt";

/**
 * Whether to re-send now. A missing or unreadable time, or one in the future
 * (a phone's clock set back), counts as "never": re-sending one time too
 * many costs nothing, missing one costs a client their notifications.
 */
export function shouldResend(lastResentAt: number | null, now: number): boolean {
  if (lastResentAt === null || !Number.isFinite(lastResentAt) || lastResentAt > now) return true;
  return now - lastResentAt >= RESEND_EVERY_MS;
}

/**
 * What to show once the server has been asked whether it stores this device.
 * A browser subscription with no row behind it receives nothing, so it is
 * "off", and the app asks for it to be turned on again. `null` is a check
 * that failed (offline, busy): no proof of anything, so the browser's own
 * answer stands.
 */
export function stateAfterCheck(stored: boolean | null): "on" | "off" {
  return stored === false ? "off" : "on";
}
