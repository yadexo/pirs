/**
 * Why a push did not arrive, said in the logs.
 *
 * Every way a notification could fail to arrive used to be silent: a push
 * service refusing the message (a 403 for VAPID keys the device did not
 * subscribe with, say) only added one to a count nobody saw, a device found
 * gone was deleted without a word, a client with no device at all was
 * indistinguishable from one who was sent something, and with the VAPID keys
 * missing the service messages returned before trying. Each now leaves one
 * line, prefixed [web-push], that says which — and never the endpoint's full
 * address, which is what lets anyone send to that device.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import webpush, { WebPushError } from "web-push";

const rows = vi.hoisted(() => ({ list: [] as { id: string; endpoint: string; p256dh: string; auth: string; origin?: string | null }[] }));
vi.mock("@/lib/db", () => ({
  rawDb: {
    pushSubscription: {
      findMany: vi.fn(async () => rows.list),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    clinicDomain: { findMany: vi.fn(async () => []) },
  },
}));

const { deliver, sendToClient, notifyClientQuietly } = await import("@/lib/web-push");

const TOKEN = "dGhpcy1pcy10aGUtZGV2aWNlcy1zZWNyZXQtcGF0aA";
const sub = (id: string, service = "web.push.apple.com") => ({ id, endpoint: `https://${service}/${TOKEN}-${id}`, p256dh: "key", auth: "auth", origin: "https://login.pirs.io" });
const refusal = (status: number, body: string) => new WebPushError("Received unexpected response code", status, {}, body, `https://web.push.apple.com/${TOKEN}`);

/** Every [web-push] line written while `run` runs, at any level. */
async function logged(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    const text = args.map(String).join(" ");
    if (text.startsWith("[web-push]")) lines.push(text);
  };
  for (const level of ["info", "warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(record);
  await run();
  return lines;
}

describe("push logging", () => {
  beforeEach(() => {
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = "mailto:test@example.com";
    rows.list = [];
  });
  afterEach(() => vi.restoreAllMocks());

  it("names a refused send: status, push service, origin and the service's own reason", async () => {
    const lines = await logged(() => deliver([sub("a")], { title: "T", body: "B" }, async () => {
      throw refusal(403, '{"reason":"BadJwtToken"}');
    }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[web-push\] send failed/);
    expect(lines[0]).toContain("status=403");
    expect(lines[0]).toContain("service=web.push.apple.com");
    expect(lines[0]).toContain("origin=https://login.pirs.io");
    expect(lines[0]).toContain("BadJwtToken");
  });

  it("names a device removed as gone", async () => {
    const lines = await logged(() => deliver([sub("a", "fcm.googleapis.com")], { title: "T", body: "B" }, async () => {
      throw refusal(410, "push subscription has unsubscribed or expired.");
    }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[web-push\] device removed/);
    expect(lines[0]).toContain("status=410");
    expect(lines[0]).toContain("service=fcm.googleapis.com");
  });

  it("names a failure that never reached the push service", async () => {
    const lines = await logged(() => deliver([sub("a")], { title: "T", body: "B" }, async () => {
      throw new Error(`getaddrinfo ENOTFOUND https://web.push.apple.com/${TOKEN}-a`);
    }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[web-push\] send failed/);
    expect(lines[0]).toContain("status=none");
    expect(lines[0]).toContain("ENOTFOUND");
  });

  it("never writes the endpoint's address, from the row or from the service's answer", async () => {
    const lines = await logged(() => deliver([sub("a"), sub("b")], { title: "T", body: "B" }, async () => {
      throw refusal(400, `bad request for https://web.push.apple.com/${TOKEN}-a and ${TOKEN}`);
    }));
    expect(lines.length).toBe(2);
    for (const line of lines) expect(line).not.toContain(TOKEN);
  });

  it("says nothing when every device took the message", async () => {
    expect(await logged(() => deliver([sub("a")], { title: "T", body: "B" }, async () => ({}) as never))).toEqual([]);
  });

  it("names a client with no device at all", async () => {
    const lines = await logged(() => sendToClient("user-1", { title: "T", body: "B" }));
    expect(lines).toEqual(["[web-push] nothing sent: no devices for user user-1"]);
  });

  it("names the missing VAPID setting, once, when a service message cannot go out", async () => {
    delete process.env.VAPID_PRIVATE_KEY;
    const lines = await logged(async () => {
      await notifyClientQuietly("user-1", { title: "T", body: "B" });
      await notifyClientQuietly("user-2", { title: "T", body: "B" });
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("[web-push] nothing sent: VAPID_PRIVATE_KEY not set");
  });

  // docs/security/review-2026-12.md, J-2: a push service that never answered held a whole campaign.
  it("gives a push service ten seconds, and counts a device that took longer as failed", async () => {
    const { PUSH_TIMEOUT_MS } = await import("@/lib/web-push");
    const send = vi.spyOn(webpush, "sendNotification").mockRejectedValue(new Error("Socket timeout"));
    rows.list = [sub("slow")];
    let outcome: Awaited<ReturnType<typeof sendToClient>> | undefined;
    await logged(async () => {
      outcome = await sendToClient("user-1", { title: "T", body: "B" });
    });
    expect(PUSH_TIMEOUT_MS).toBe(10_000);
    expect(send.mock.calls[0]![2]).toMatchObject({ timeout: 10_000 });
    expect(outcome).toEqual({ sent: 0, removed: 0, failed: 1 });
  });
});
