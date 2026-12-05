import webpush, { type PushSubscription as WebPushSubscription, type SendResult, WebPushError } from "web-push";
import { rawDb } from "@/lib/db";
import { pushBasePath } from "@/lib/push-base-path";

/**
 * Web Push for the clients' installed apps.
 *
 * Sending is best-effort by design: a notification is a courtesy on top of
 * something that already happened (an order was paid, a refund went through).
 * If a push service is down, or a phone has been wiped, the order is still
 * paid — so `notifyClientQuietly` swallows everything, and only the routes a
 * client triggers themselves report a failure back.
 *
 * Subscriptions are pruned as they die. A push service answers 404 or 410 for
 * an endpoint that no longer exists (app deleted, permission revoked), and
 * keeping those rows would mean retrying a dead device forever.
 */

export interface PushMessage {
  title: string;
  body: string;
  /**
   * Path *inside* the clinic's app, e.g. "/shop" — not "/riverside/shop".
   *
   * Where the clinic's app sits differs per device: the root of the clinic's
   * own domain, "/riverside" on the shared host. The prefix is added per
   * subscription at send time (lib/push-base-path.ts), because the service
   * worker resolves this against its own origin and one payload for every
   * device would be right for at most one of them.
   */
  url?: string;
  /** Replaces an earlier notification with the same tag instead of stacking. */
  tag?: string;
  icon?: string;
}

export interface PushOutcome {
  /** Devices the push service accepted the message for. */
  sent: number;
  /** Subscriptions deleted because the device is gone. */
  removed: number;
  /** Devices that failed for some other reason (service down, too large). */
  failed: number;
}

export function vapidConfigured(): boolean {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT);
}

export function vapidPublicKey(): string | null {
  return process.env.VAPID_PUBLIC_KEY ?? null;
}

class VapidNotConfiguredError extends Error {
  constructor() {
    super("Push notifications aren't set up on this platform yet.");
  }
}

function configure() {
  if (!vapidConfigured()) throw new VapidNotConfiguredError();
  webpush.setVapidDetails(process.env.VAPID_SUBJECT!, process.env.VAPID_PUBLIC_KEY!, process.env.VAPID_PRIVATE_KEY!);
}

export interface StoredSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** Where this device subscribed from; decides what its payload's paths mean. */
  origin?: string | null;
  /** The clinic whose app the paths are inside. */
  tenant?: { slug: string } | null;
}

/** The send call, as an argument so tests don't need a push service. */
export type Sender = (subscription: WebPushSubscription, payload: string) => Promise<SendResult>;

/**
 * How long one push service may take to answer. There was no limit, so one
 * that never answered held a whole campaign (docs/security/review-2026-12.md,
 * J-2); a timed-out device counts as failed, like any other error.
 */
export const PUSH_TIMEOUT_MS = 10_000;

const realSender: Sender = (subscription, payload) =>
  webpush.sendNotification(subscription, payload, { TTL: 60 * 60 * 24, timeout: PUSH_TIMEOUT_MS });

/** HTTP statuses that mean "this device is gone", rather than "try again". */
function isGone(err: unknown): boolean {
  return err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410);
}

/*
 * Why a push did not arrive, one [web-push] line each, so Vercel's logs can
 * answer it (tests/web-push-logging.test.ts). An endpoint's full address is
 * what lets anyone send to that device, so only its host — which push
 * service — is ever written, and anything address-shaped in a push service's
 * answer is cut down the same way.
 */

/** The push service a device's endpoint belongs to: web.push.apple.com, fcm.googleapis.com, … */
function serviceOf(endpoint: string): string {
  try {
    return new URL(endpoint).hostname || "unknown";
  } catch {
    return "unknown";
  }
}

/** A push service's answer, short and on one line, with any address or token in it reduced. */
function reasonOf(err: unknown): string {
  const raw = err instanceof WebPushError ? err.body || err.message : err instanceof Error ? err.message : String(err);
  return raw
    .replace(/https?:\/\/([^/\s"']+)[^\s"']*/g, "$1/…")
    .replace(/[A-Za-z0-9_-]{24,}/g, "…")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function logSendProblem(row: StoredSubscription, err: unknown, gone: boolean) {
  const status = err instanceof WebPushError ? String(err.statusCode) : "none";
  const where = `status=${status} service=${serviceOf(row.endpoint)} origin=${row.origin ?? "none"}`;
  if (gone) console.info(`[web-push] device removed ${where}`);
  else console.warn(`[web-push] send failed ${where} reason="${reasonOf(err)}"`);
}

/** Said once per server instance: a missing key is the same answer for every message. */
let toldMissingKeys = false;
function missingVapid(): string[] {
  return (["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const).filter((name) => !process.env[name]);
}

/**
 * Sends one message to a set of devices, deleting the ones that are gone.
 * Exported for the tests; callers use the two functions below.
 */
export async function deliver(subscriptions: StoredSubscription[], message: PushMessage, send: Sender = realSender): Promise<PushOutcome> {
  if (subscriptions.length === 0) return { sent: 0, removed: 0, failed: 0 };
  configure();

  const dead: string[] = [];
  const alive: string[] = [];
  let failed = 0;

  // One payload per *origin*, not per device: a clinic with a domain has at
  // most two, and composing the same string a thousand times would be waste.
  const payloads = new Map<string, string>();
  const payloadFor = async (row: StoredSubscription): Promise<string> => {
    const slug = row.tenant?.slug;
    // Nothing to place, or nowhere to place it against: send as it is. A test
    // notification carries no path at all.
    if (!slug || (!message.url && !message.icon)) return JSON.stringify(message);
    const key = row.origin ?? "";
    const cached = payloads.get(key);
    if (cached) return cached;
    const base = await pushBasePath(row.origin, slug);
    const composed = JSON.stringify({
      ...message,
      ...(message.url ? { url: `${base}${message.url}` } : {}),
      ...(message.icon ? { icon: `${base}${message.icon}` } : {}),
    });
    payloads.set(key, composed);
    return composed;
  };

  await Promise.all(
    subscriptions.map(async (row) => {
      try {
        await send({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, await payloadFor(row));
        alive.push(row.id);
      } catch (err) {
        const gone = isGone(err);
        if (gone) dead.push(row.id);
        else failed += 1;
        logSendProblem(row, err, gone);
      }
    }),
  );

  if (dead.length) await rawDb.pushSubscription.deleteMany({ where: { id: { in: dead } } });
  if (alive.length) await rawDb.pushSubscription.updateMany({ where: { id: { in: alive } }, data: { lastUsedAt: new Date() } });

  return { sent: alive.length, removed: dead.length, failed };
}

const SELECT = { id: true, endpoint: true, p256dh: true, auth: true, origin: true, tenant: { select: { slug: true } } } as const;

/** Every device belonging to one client. */
export async function sendToClient(userId: string, message: PushMessage, send?: Sender): Promise<PushOutcome> {
  const subscriptions = await rawDb.pushSubscription.findMany({ where: { userId }, select: SELECT });
  // A client whose app says "on" while no device is stored here looks just
  // like one who was sent something, unless this is said.
  if (subscriptions.length === 0) console.info(`[web-push] nothing sent: no devices for user ${userId}`);
  return deliver(subscriptions, message, send);
}

/**
 * For callers that must not fail because a notification did: the Stripe
 * webhook above all, where an exception would make Stripe retry an event that
 * has already been applied.
 */
export async function notifyClientQuietly(userId: string, message: PushMessage): Promise<void> {
  if (!vapidConfigured()) {
    if (!toldMissingKeys) {
      toldMissingKeys = true;
      console.warn(`[web-push] nothing sent: ${missingVapid().join(", ")} not set`);
    }
    return;
  }
  try {
    await sendToClient(userId, message);
  } catch (err) {
    console.error(`[web-push] could not notify ${userId}:`, err instanceof Error ? err.message : err);
  }
}
