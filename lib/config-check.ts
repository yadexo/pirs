/**
 * Which settings real production is missing, by group.
 *
 * A setting lost in a Vercel change or a key rotation used to show up only
 * when something needed it: the scheduler getting 503s with no CRON_SECRET,
 * Stripe retrying against 501s with no webhook secret, every push dropped
 * with no VAPID keys — each found when a client said "I never got it"
 * (docs/security/review-2026-12.md, E-1). This names them, once at startup
 * (instrumentation.ts, through error reporting) and on every /api/health.
 *
 * Only on real production (the same signal as lib/deploy-env.ts): staging and
 * a developer's machine run on mocks and test keys by design. Names only,
 * never a value. Nothing here throws or stops the app: one missing push key
 * must not take the site down. No imports, so it is safe anywhere.
 * (tests/config-check.test.ts)
 */

export type SettingGroup = "auth" | "cron" | "payments" | "stripe-webhook" | "push" | "email" | "storage" | "error-reporting";

export interface MissingGroup {
  group: SettingGroup;
  /** The variable names that are missing or wrong. Never their values. */
  names: string[];
}

type Env = Record<string, string | undefined>;

const set = (env: Env, name: string) => Boolean(env[name]?.trim());
const unset = (env: Env, names: string[]) => names.filter((n) => !set(env, n));
const is = (env: Env, name: string, value: string) => env[name]?.trim() === value;

/**
 * What each group needs. A provider switch that is not the real one counts as
 * missing: with PAYMENT_PROVIDER, EMAIL_PROVIDER or STORAGE_PROVIDER on
 * anything else, production quietly runs the mock or the local disk.
 */
const CHECKS: { group: SettingGroup; missing: (env: Env) => string[] }[] = [
  { group: "auth", missing: (env) => unset(env, ["AUTH_SECRET"]) },
  { group: "cron", missing: (env) => unset(env, ["CRON_SECRET"]) },
  {
    group: "payments",
    missing: (env) => [...(is(env, "PAYMENT_PROVIDER", "stripe") ? [] : ["PAYMENT_PROVIDER"]), ...unset(env, ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY"])],
  },
  // Client payments are charged on the clinics' connected accounts, so it is
  // the Connect endpoint's secret that matters. STRIPE_WEBHOOK_SECRET, for the
  // platform account, is optional (docs/operations/go-live-checklist.md, C.2).
  { group: "stripe-webhook", missing: (env) => unset(env, ["STRIPE_CONNECT_WEBHOOK_SECRET"]) },
  { group: "push", missing: (env) => unset(env, ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"]) },
  {
    // The detail — quotes, case, an address with no @ — is said by lib/email-config-warning.ts.
    group: "email",
    missing: (env) => [...(is(env, "EMAIL_PROVIDER", "resend") ? [] : ["EMAIL_PROVIDER"]), ...unset(env, ["RESEND_API_KEY", "EMAIL_FROM"])],
  },
  {
    group: "storage",
    missing: (env) => [
      ...(is(env, "STORAGE_PROVIDER", "s3") ? [] : ["STORAGE_PROVIDER"]),
      ...unset(env, ["S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_PUBLIC_URL"]),
    ],
  },
  // Either will do. With neither, a caught failure is a log line nobody reads,
  // and so is this very check.
  { group: "error-reporting", missing: (env) => (set(env, "SENTRY_DSN") || set(env, "ERROR_WEBHOOK_URL") ? [] : ["SENTRY_DSN or ERROR_WEBHOOK_URL"]) },
];

export function missingSettings(env: Env = process.env): MissingGroup[] {
  const production = env.VERCEL_ENV === "production" || env.APP_ENV === "production";
  if (!production) return [];
  return CHECKS.map(({ group, missing }) => ({ group, names: missing(env) })).filter((g) => g.names.length > 0);
}
