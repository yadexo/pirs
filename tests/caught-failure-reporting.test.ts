/**
 * Failures caught in the money and job paths are reported, not just logged.
 *
 * docs/security/review-2026-12.md, O-1: the Stripe webhook, the cron jobs,
 * refunds and checkout all caught their errors and wrote a console line that
 * nobody is alerted to. Sentry and the error webhook only ever heard about
 * errors nobody caught, so a webhook failing on every delivery went unseen.
 * These files now report through reportCaught (lib/observability.ts).
 *
 * This fails for any console.error in them that is not on the list below:
 * a new catch in a money path has to report, or say here why it need not.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FILES = [
  "app/api/webhooks/stripe/route.ts",
  "app/api/cron/[job]/route.ts",
  "lib/stripe-webhook.ts",
  "lib/payment-settlement.ts",
  "lib/refunds.ts",
  "lib/cron/jobs.ts",
  "lib/cron/marketing.ts",
  "lib/membership-price-rollout.ts",
  "lib/actions/client-app.ts",
];

/** The text a console.error that is allowed to stay a log line contains, and why. */
const LOG_ONLY: Record<string, string> = {
  "Apple Pay domain": "Apple Pay is a convenience; card payments work without it, and the clinic can re-run it.",
  "ignored: membership": "A final invoice settling after a cancellation is expected, not a fault.",
  "notice not sent": "A push that did not arrive; the payment it was about is already applied.",
  "closing email not sent": "The account is already closed; the email is a courtesy.",
};

describe("caught failures in money and job paths are reported", () => {
  for (const file of FILES) {
    it(`${file} reports its caught failures`, () => {
      const source = readFileSync(join(process.cwd(), file), "utf8");
      const lines = source.split(/\r?\n/);
      const unreported = lines
        .map((line, i) => ({ line, at: i + 1 }))
        .filter(({ line }) => line.includes("console.error"))
        // A multi-line call carries its message on the next line.
        .filter(({ at }) => {
          const text = `${lines[at - 1]} ${lines[at] ?? ""}`;
          return !Object.keys(LOG_ONLY).some((allowed) => text.includes(allowed));
        })
        .map(({ line, at }) => `${file}:${at}: ${line.trim()}`);
      expect(unreported).toEqual([]);
    });
  }

  it("every file on the list really reports something", () => {
    for (const file of FILES) {
      expect(readFileSync(join(process.cwd(), file), "utf8"), file).toContain("reportCaught(");
    }
  });
});
