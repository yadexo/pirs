/**
 * Go-live leftovers (docs/operations/go-live-checklist.md T-6 to T-9).
 *
 * - The old campaign sender that emailed the literal customer@example.com is
 *   gone, and so are the SMS and "web push" stubs only it could reach. Real
 *   push is VAPID web push (lib/web-push.ts); SMS is not built.
 * - The example config shows the real shape of the sender addresses.
 * - The README no longer documents variables nothing reads, and says where
 *   rate limits really live (Postgres, lib/rate-limit.ts).
 */
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";

const README = readFileSync("README.md", "utf8");
const ENV = readFileSync(".env.example", "utf8");

describe("dead notification code", () => {
  it("is deleted", () => {
    for (const file of ["lib/notifications-service.ts", "lib/providers/notifications/sms.ts", "lib/providers/notifications/push.ts"]) {
      expect(existsSync(file), file).toBe(false);
    }
    const index = readFileSync("lib/providers/notifications/index.ts", "utf8");
    expect(index).not.toMatch(/getChannelProvider|getSmsProvider|getPushProvider/);
  });

  it("no longer decides whether the clinic sees push as set up", () => {
    const load = readFileSync("app/m/[merchantId]/app-builder/settings/load.ts", "utf8");
    expect(load).not.toMatch(/PUSH_PROVIDER/);
    expect(load).toMatch(/vapidConfigured\(\)/);
  });
});

describe(".env.example", () => {
  it("uses the real sender address shapes, not example.com", () => {
    expect(ENV).not.toMatch(/@example\.com/);
    expect(ENV).toMatch(/^VAPID_SUBJECT="mailto:ops@deza\.ai"$/m);
    expect(ENV).toMatch(/^EMAIL_FROM="Deza <no-reply@mail\.deza\.ai>"$/m);
  });

  it("lists no variable that nothing reads", () => {
    expect(ENV).not.toMatch(/TWILIO_|WEB_PUSH_|SMS_PROVIDER|PUSH_PROVIDER/);
  });
});

describe("README", () => {
  it("documents the push and email that really exist, not Twilio or WEB_PUSH", () => {
    expect(README).not.toMatch(/TWILIO_|WEB_PUSH_|SMS_PROVIDER|PUSH_PROVIDER/);
    expect(README).toMatch(/`VAPID_PUBLIC_KEY`/);
  });

  it("says rate limiting is stored in Postgres", () => {
    expect(README).not.toMatch(/in-memory/i);
    expect(README).toMatch(/\*\*Rate limiting\*\* \(`lib\/rate-limit\.ts`\) is stored in Postgres/);
  });
});
