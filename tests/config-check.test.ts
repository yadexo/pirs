/**
 * Real production names the settings it is missing, at startup and on
 * /api/health, instead of waiting for a client to hit the symptom
 * (docs/security/review-2026-12.md, E-1).
 */
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("server-only", () => ({}));
const reported = vi.hoisted(() => vi.fn(async (_error: unknown, _where: string, _context?: object) => {}));
vi.mock("@/lib/observability", async (importOriginal) => ({ ...(await importOriginal<object>()), reportCaught: reported }));
const db = vi.hoisted(() => ({ up: true }));
vi.mock("@/lib/db", () => ({
  rawDb: {
    $queryRaw: async () => {
      if (!db.up) throw new Error("down");
      return [{ "?column?": 1 }];
    },
  },
}));

const { missingSettings } = await import("@/lib/config-check");

const SECRET = "sk_live_DoNotEverPrintThis";
const complete = {
  VERCEL_ENV: "production",
  AUTH_SECRET: "a",
  CRON_SECRET: "c",
  PAYMENT_PROVIDER: "stripe",
  STRIPE_SECRET_KEY: SECRET,
  STRIPE_PUBLISHABLE_KEY: "pk_live_x",
  STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_x",
  VAPID_PUBLIC_KEY: "v",
  VAPID_PRIVATE_KEY: "v",
  VAPID_SUBJECT: "mailto:x@example.com",
  EMAIL_PROVIDER: "resend",
  RESEND_API_KEY: "re_x",
  EMAIL_FROM: "no-reply@mail.example.com",
  STORAGE_PROVIDER: "s3",
  S3_BUCKET: "b",
  S3_ACCESS_KEY_ID: "k",
  S3_SECRET_ACCESS_KEY: "s",
  S3_PUBLIC_URL: "https://cdn.example.com",
  SENTRY_DSN: "https://k@o1.ingest.sentry.io/1",
};
const prod = (over: Record<string, string | undefined> = {}) => ({ ...complete, ...over });

describe("the production settings check", () => {
  it("finds nothing missing in a complete production setup", () => {
    expect(missingSettings(prod())).toEqual([]);
    // Either error destination will do; the platform webhook secret is optional.
    expect(missingSettings(prod({ SENTRY_DSN: undefined, ERROR_WEBHOOK_URL: "https://hooks.example.com/x" }))).toEqual([]);
  });

  it("says nothing off production, where mocks and test keys are the point", () => {
    expect(missingSettings({})).toEqual([]);
    expect(missingSettings({ VERCEL_ENV: "preview" })).toEqual([]);
    expect(missingSettings({ APP_ENV: "production" }).length).toBeGreaterThan(0);
  });

  it("names each missing group and the variables in it", () => {
    expect(missingSettings(prod({ CRON_SECRET: undefined, VAPID_PRIVATE_KEY: "  ", STRIPE_CONNECT_WEBHOOK_SECRET: undefined }))).toEqual([
      { group: "cron", names: ["CRON_SECRET"] },
      { group: "stripe-webhook", names: ["STRIPE_CONNECT_WEBHOOK_SECRET"] },
      { group: "push", names: ["VAPID_PRIVATE_KEY"] },
    ]);
  });

  it("counts a provider switch left on the mock or the local disk as missing", () => {
    expect(missingSettings(prod({ PAYMENT_PROVIDER: "mock", EMAIL_PROVIDER: "Resend", STORAGE_PROVIDER: undefined })).map((g) => [g.group, g.names])).toEqual([
      ["payments", ["PAYMENT_PROVIDER"]],
      ["email", ["EMAIL_PROVIDER"]],
      ["storage", ["STORAGE_PROVIDER"]],
    ]);
    expect(missingSettings(prod({ SENTRY_DSN: undefined }))).toEqual([{ group: "error-reporting", names: ["SENTRY_DSN or ERROR_WEBHOOK_URL"] }]);
  });

  it("never carries a value", () => {
    const text = JSON.stringify(missingSettings(prod({ CRON_SECRET: undefined, AUTH_SECRET: undefined })));
    expect(text).not.toContain(SECRET);
  });
});

describe("where it is said", () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
    reported.mockClear();
    db.up = true;
    vi.restoreAllMocks();
  });
  const use = (env: Record<string, string | undefined>) => {
    process.env = { ...original };
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  it("reports each missing group once at startup, by name only, and carries on", async () => {
    use({ ...prod({ CRON_SECRET: undefined, VAPID_PUBLIC_KEY: undefined }), NEXT_RUNTIME: "nodejs" });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { register } = await import("@/instrumentation");
    expect(() => register()).not.toThrow();
    expect(reported.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["Missing setting on production: CRON_SECRET", "startup:config:cron"],
      ["Missing setting on production: VAPID_PUBLIC_KEY", "startup:config:push"],
    ]);
  });

  it("reports nothing at startup when everything is set", async () => {
    use({ ...prod(), NEXT_RUNTIME: "nodejs" });
    const { register } = await import("@/instrumentation");
    register();
    expect(reported).not.toHaveBeenCalled();
  });

  it("/api/health names the missing groups, never a value, and still answers 200", async () => {
    use(prod({ STRIPE_CONNECT_WEBHOOK_SECRET: undefined, VAPID_SUBJECT: undefined }));
    const { GET } = await import("@/app/api/health/route");
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: "degraded", missing: ["stripe-webhook", "push"] });
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it("/api/health is plain ok when nothing is missing, and 503 when the database is down", async () => {
    use(prod());
    const { GET } = await import("@/app/api/health/route");
    expect(await (await GET()).json()).toEqual({ status: "ok" });
    db.up = false;
    const down = await GET();
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ status: "unavailable" });
  });
});
