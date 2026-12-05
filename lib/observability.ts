/**
 * Server error reporting with no SDK. Next.js calls `onRequestError` (see
 * instrumentation.ts) for every unhandled error in a route, page, action or
 * middleware; this turns it into one structured log line and, if configured,
 * forwards the same report to Sentry and/or a generic webhook.
 *
 * Why not the Sentry SDK: bundling it for the Edge runtime took production
 * builds from under a minute to over ten on this project. Sentry still gets
 * the error — `sendToSentry` below talks to Sentry's own ingest API
 * directly, as one small POST, which is all this needs: Sentry accepts a
 * plain HTTP envelope from anything that can build one, no SDK required.
 * ERROR_WEBHOOK_URL still works too, for anything else that wants the same
 * JSON (Better Stack, Axiom, Slack, a log drain).
 *
 * This platform holds clinic and client data, so a report carries only what
 * is needed to fix a bug — error, stack, route, method. Never headers,
 * cookies, bodies, query strings or user identity.
 */

export interface ErrorReport {
  level: "error";
  message: string;
  name: string;
  stack?: string;
  digest?: string;
  method: string;
  path: string;
  routePath?: string;
  routeType?: string;
  environment: string;
  timestamp: string;
}

interface RequestInfo {
  path: string;
  method: string;
}

interface RequestContext {
  routePath?: string;
  routeType?: string;
}

/**
 * A Prisma error's message can print the whole failed query, arguments
 * included — a client's name, email or note — so for those only the name,
 * the code and where it was thrown are sent: the message is dropped, from the
 * stack's first lines too (docs/security/review-2026-12.md, O-2).
 */
function withoutQueryData(err: Error): { message: string; stack: string | undefined } {
  if (!err.name.startsWith("PrismaClient")) return { message: err.message, stack: err.stack };
  const code = (err as Error & { code?: unknown }).code;
  const message = typeof code === "string" ? `${err.name} ${code}` : err.name;
  const frames = err.stack?.split("\n").filter((line) => /^\s+at /.test(line)) ?? [];
  return { message, stack: frames.length ? [message, ...frames].join("\n") : undefined };
}

export function buildErrorReport(error: unknown, request: RequestInfo, context: RequestContext = {}, now = new Date()): ErrorReport {
  const err = error instanceof Error ? error : new Error(String(error));
  const { message, stack } = withoutQueryData(err);
  return {
    level: "error",
    message,
    name: err.name,
    stack,
    digest: (err as Error & { digest?: string }).digest,
    method: request.method,
    // The query string can carry tokens and search terms; drop it.
    path: request.path.split("?")[0] ?? request.path,
    routePath: context.routePath,
    routeType: context.routeType,
    environment: process.env.APP_ENV ?? process.env.NODE_ENV ?? "development",
    timestamp: now.toISOString(),
  };
}

/** Ids that say which record a caught failure was about. Never names, emails or free text. */
export type CaughtContext = Record<string, string | number | boolean | null | undefined>;

export interface CaughtReport extends ErrorReport {
  context?: Record<string, string | number | boolean>;
}

/** Longer than any id this app stores (cuid, Stripe's evt_/pi_/re_/acct_). */
const MAX_CONTEXT_VALUE = 80;

/**
 * Keeps the context values that can be ids and drops everything else. The
 * caller is meant to pass ids only; this is what holds if one forgets.
 */
function idsOnly(context: CaughtContext): Record<string, string | number | boolean> {
  const kept: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(context)) {
    if (typeof value === "number" || typeof value === "boolean") kept[key] = value;
    else if (typeof value === "string" && value.length <= MAX_CONTEXT_VALUE && !value.includes("@") && !/\s/.test(value)) kept[key] = value;
  }
  return kept;
}

/**
 * A failure the code caught and handled, reported anyway.
 *
 * onRequestError only hears about errors nobody caught. The Stripe webhook,
 * the cron jobs, refunds and checkout all catch theirs, answer with a status,
 * and used to leave nothing but a log line nobody is alerted to — so a
 * webhook failing on every delivery went unnoticed until a client asked
 * where their order was (docs/security/review-2026-12.md, O-1). `where`
 * names the place ("stripe-webhook", "cron:cleanup"); the context carries ids.
 */
export function buildCaughtReport(error: unknown, where: string, context: CaughtContext = {}, now = new Date()): CaughtReport {
  const report: CaughtReport = buildErrorReport(error, { path: where, method: "CAUGHT" }, { routeType: "caught" }, now);
  const ids = idsOnly(context);
  if (Object.keys(ids).length > 0) report.context = ids;
  return report;
}

/** Reports a caught failure: one log line, plus Sentry and the webhook when configured. Never throws. */
export async function reportCaught(
  error: unknown,
  where: string,
  context: CaughtContext = {},
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  try {
    await reportError(buildCaughtReport(error, where, context), env);
  } catch {
    // Reporting a failure must never become a second one.
  }
}

export async function reportError(report: ErrorReport, env: Record<string, string | undefined> = process.env): Promise<void> {
  console.error(JSON.stringify(report));

  await Promise.all([sendToSentry(report, env.SENTRY_DSN), sendToWebhook(report, env.ERROR_WEBHOOK_URL)]);
}

async function sendToWebhook(report: ErrorReport, url: string | undefined): Promise<void> {
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
      // Reporting must never hold up or crash the request it is reporting on.
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // The log line above is the fallback record.
  }
}

interface SentryTarget {
  /** Where the envelope POSTs to: https://<host>/api/<projectId>/envelope/ */
  ingestUrl: string;
  publicKey: string;
  /** The DSN as given — the envelope's own header field wants it verbatim, not reconstructed. */
  dsn: string;
}

/**
 * A Sentry DSN, as copied from Project Settings → Client Keys, looks like
 * `https://<public key>@<host>/<project id>` (self-hosted Sentry may add a
 * path prefix before the project id — handled by taking the last segment).
 * Returns null for anything that isn't a well-formed DSN, so a typo disables
 * Sentry reporting rather than crashing the app that's trying to report an
 * unrelated error.
 */
export function parseSentryDsn(dsn: string | undefined): SentryTarget | null {
  if (!dsn) return null;
  try {
    const url = new URL(dsn);
    const publicKey = url.username;
    const projectId = url.pathname.split("/").filter(Boolean).pop();
    if (!publicKey || !projectId) return null;
    return { ingestUrl: `${url.protocol}//${url.host}/api/${projectId}/envelope/`, publicKey, dsn };
  } catch {
    return null;
  }
}

/**
 * Builds a minimal Sentry envelope — two JSON lines, newline-separated — for
 * one message-level event. Not the full exception/stacktrace-frame shape the
 * SDK sends (that needs parsing the stack into {filename, lineno, function}
 * frames, which buys grouping quality the SDK gives for free); Sentry still
 * accepts and displays this, searchable by message, route and environment,
 * which is what "did this error happen, and where" needs.
 */
export function buildSentryEnvelope(report: ErrorReport, target: SentryTarget): string {
  const eventId = crypto.randomUUID().replace(/-/g, "");
  const header = { event_id: eventId, sent_at: report.timestamp, dsn: target.dsn };
  const item = { type: "event" };
  const event = {
    event_id: eventId,
    timestamp: report.timestamp,
    platform: "node",
    level: report.level,
    environment: report.environment,
    message: { formatted: `${report.name}: ${report.message}` },
    extra: { stack: report.stack, digest: report.digest, ...((report as CaughtReport).context ? { context: (report as CaughtReport).context } : {}) },
    tags: { route: report.routePath ?? report.path, routeType: report.routeType, method: report.method },
  };
  return [JSON.stringify(header), JSON.stringify(item), JSON.stringify(event)].join("\n");
}

async function sendToSentry(report: ErrorReport, dsn: string | undefined): Promise<void> {
  const target = parseSentryDsn(dsn);
  if (!target) return;
  try {
    await fetch(target.ingestUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-sentry-envelope",
        "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=pirs-observability/1.0, sentry_key=${target.publicKey}`,
      },
      body: buildSentryEnvelope(report, target),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // The log line in reportError is the fallback record.
  }
}
