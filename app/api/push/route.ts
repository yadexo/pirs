import { NextResponse } from "next/server";
import { withAuthErrors } from "@/lib/route-auth";
import { z } from "zod";
import { requireCustomerContext } from "@/lib/rbac";
import { rawDb } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { notifyClientQuietly, sendToClient, vapidConfigured, vapidPublicKey } from "@/lib/web-push";
import { recordPromptEvent } from "@/lib/notification-prompt-data";

/**
 * The client app's own push endpoint: subscribe, unsubscribe, send yourself a
 * test. One route rather than three, because all three need the same thing —
 * the signed-in client — and differ only in a verb.
 *
 * A client can only ever act on their own subscriptions: the row is written
 * with the session's own user and tenant, never with anything the browser
 * sends, so there is nothing to forge.
 */

/**
 * Testing notifications means sending several in a row — on a locked phone,
 * then an unlocked one, then after reinstalling. An hour's wait between
 * batches made that painful, so the window is short and the burst small.
 */
const TESTS_PER_WINDOW = 5;
const TEST_WINDOW_MS = 2 * 60 * 1000;

const subscribe = z.object({
  action: z.literal("subscribe"),
  endpoint: z.string().url().max(2000),
  keys: z.object({ p256dh: z.string().min(1).max(500), auth: z.string().min(1).max(500) }),
  /** Where the client tapped, for the clinic's tally. Not trusted for anything else. */
  surface: z.enum(["SHEET", "CARD", "SETTINGS"]).optional(),
  /** The "also send me offers" box, when the prompt showed one and it was ticked. */
  offers: z.boolean().optional(),
  /**
   * The app's daily re-send of a subscription it already has
   * (lib/push-sync.ts): puts the device back if the server lost it, and is
   * not turning anything on — no welcome push, no tally, no consent change.
   */
  quiet: z.boolean().optional(),
});
const unsubscribe = z.object({ action: z.literal("unsubscribe"), endpoint: z.string().url().max(2000) });
const test = z.object({ action: z.literal("test") });
/**
 * Whether this client has this device stored. The app asks on start: a
 * browser subscription with no row here receives nothing (lib/push-sync.ts).
 * A POST, not a GET, so the endpoint — which lets anyone send to the device —
 * never sits in a URL or an access log.
 */
const check = z.object({ action: z.literal("check"), endpoint: z.string().url().max(2000) });
const body = z.discriminatedUnion("action", [subscribe, unsubscribe, test, check]);

/** Tells the browser which key to subscribe with, and whether it is worth asking. */
export const GET = withAuthErrors(async () => {
  const { user } = await requireCustomerContext();
  const devices = await rawDb.pushSubscription.count({ where: { userId: user.id } });
  return NextResponse.json({ configured: vapidConfigured(), publicKey: vapidPublicKey(), devices });
});

/** The origin this request arrived on, behind a proxy or not. */
function requestOrigin(req: Request): string {
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
  const proto = req.headers.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return host ? `${proto}://${host}` : "";
}

export const POST = withAuthErrors(async (req: Request) => {
  const { db, user } = await requireCustomerContext();
  if (!vapidConfigured()) {
    return NextResponse.json({ error: "Push notifications aren't set up on this platform yet." }, { status: 501 });
  }

  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "That request didn't make sense." }, { status: 400 });
  const input = parsed.data;

  if (input.action === "unsubscribe") {
    // Scoped to this client: one person cannot delete another's device.
    const { count } = await rawDb.pushSubscription.deleteMany({ where: { userId: user.id, endpoint: input.endpoint } });
    return NextResponse.json({ ok: true, removed: count });
  }

  if (input.action === "check") {
    // Asked on every start, by each part of the app that shows the switch,
    // so it has its own, roomier allowance. Over it, the app keeps showing
    // what the browser says (stateAfterCheck(null)).
    if (!(await rateLimit(`push:check:${user.id}`, 120, 60 * 60 * 1000)).ok) {
      return NextResponse.json({ error: "Too many checks. Try again in a while." }, { status: 429 });
    }
    // Scoped to this client like everything here: another client's device
    // reads as "not stored", which tells them nothing.
    const stored = (await rawDb.pushSubscription.count({ where: { userId: user.id, endpoint: input.endpoint } })) > 0;
    return NextResponse.json({ ok: true, stored });
  }

  const test = input.action === "test";
  const quiet = input.action === "subscribe" && input.quiet === true;
  // The window is part of the key, so changing it starts a fresh count rather
  // than leaving anyone held by a bucket that an older, longer window opened.
  // A quiet re-send counts on its own, so it never uses up a real subscribe.
  const key = test ? `push:test:${TEST_WINDOW_MS}:${user.id}` : quiet ? `push:resend:${user.id}` : `push:${input.action}:${user.id}`;
  const limit = await rateLimit(key, test ? TESTS_PER_WINDOW : 20, test ? TEST_WINDOW_MS : 60 * 60 * 1000);
  if (!limit.ok) {
    return NextResponse.json(
      {
        error: test
          ? `That's ${TESTS_PER_WINDOW} tests in ${TEST_WINDOW_MS / 60000} minutes. Wait a couple of minutes and try again.`
          : "That's a lot of tries in one hour. Give it a minute.",
      },
      { status: 429 },
    );
  }

  if (input.action === "test") {
    const devices = await rawDb.pushSubscription.count({ where: { userId: user.id } });
    if (devices === 0) {
      return NextResponse.json({ error: "This device isn't subscribed. Turn notifications off and on again." }, { status: 409 });
    }

    // Sent before replying, so the answer reports what actually happened —
    // and so tapping the button feels like pressing a button. It used to
    // wait three seconds, for testing a locked phone, which made every
    // other kind of test feel broken.
    const result = await sendToClient(user.id, {
      title: "Notifications are on",
      body: "This is what a message from your clinic will look like.",
      tag: "test",
    });
    if (result.sent === 0) {
      return NextResponse.json({ error: "No device could be reached. Turn notifications off and on again." }, { status: 502 });
    }

    return NextResponse.json({ ok: true, message: `Sent to ${result.sent} ${result.sent === 1 ? "device" : "devices"}.`, ...result });
  }

  // The endpoint identifies the device, so re-subscribing the same one moves
  // it to this account rather than leaving a second row pointing at it.
  const userAgent = req.headers.get("user-agent")?.slice(0, 300) ?? null;
  // Where this device is subscribing from, read from the request rather than
  // taken from the body: a push payload carries a path, and the same path
  // means different things on a clinic domain and on the shared host. Read
  // the same way every other host decision here is.
  const origin = requestOrigin(req);
  // A device this client had not subscribed before. Re-sending the same
  // subscription — a page that re-registers, a second tap — is not "turned on"
  // again, or the clinic's tally would count one person several times.
  const alreadyThisClients = await rawDb.pushSubscription.count({ where: { endpoint: input.endpoint, userId: user.id } });
  await rawDb.pushSubscription.upsert({
    where: { endpoint: input.endpoint },
    create: {
      tenantId: user.tenantId!,
      userId: user.id,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent,
      origin,
    },
    update: {
      tenantId: user.tenantId!,
      userId: user.id,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent,
      // Re-subscribing moves the device to wherever it is now: a client who
      // reinstalls on the clinic's new domain must stop being sent paths for
      // the shared host.
      origin,
      lastUsedAt: new Date(),
    },
  });

  // The daily re-send ends here: the device is stored again, and nothing was
  // turned on, so nothing is counted, consented to or announced.
  if (input.quiet === true) return NextResponse.json({ ok: true });

  if (alreadyThisClients === 0 && user.customerProfileId) {
    const declinesSoFar = await db.notificationPromptEvent.count({
      where: { customerProfileId: user.customerProfileId, kind: { in: ["NOT_NOW", "BLOCKED"] } },
    });
    await recordPromptEvent(db, {
      tenantId: user.tenantId!,
      customerProfileId: user.customerProfileId,
      kind: "TURNED_ON",
      surface: input.surface ?? "SETTINGS",
      stage: declinesSoFar,
    }).catch(() => {
      // The tally is a courtesy; a device that just subscribed must not be told it failed.
    });
  }

  // Turning notifications on is consent to notifications, and to nothing
  // else. It used to switch offers and promotions on as well, for anyone who
  // had not decided — agreeing to order updates was recorded as agreeing to
  // marketing, which is not something consent can be bundled into
  // (docs/security/review-2026-11.md, N-2).
  //
  // Offers are asked for on their own: a box on the prompt, unticked. Only a
  // tick is written. Leaving it alone decides nothing, and a choice already
  // made in Settings is never touched from here.
  if (input.offers === true) {
    await rawDb.customerProfile.updateMany({
      where: { id: user.customerProfileId!, marketingConsentChosenAt: null },
      data: { marketingConsent: true, marketingConsentChosenAt: new Date(), marketingConsentSource: "notifications-prompt" },
    });
  }
  // Push itself is on: it is what they just agreed to.
  await rawDb.customerProfile.updateMany({ where: { id: user.customerProfileId! }, data: { pushConsent: true } });

  // Confirms on the device itself that it works — and iOS wants the first
  // notification soon after permission is granted.
  await notifyClientQuietly(user.id, {
    title: "Notifications are on",
    body: "You'll hear from your clinic here.",
    tag: "welcome",
  });
  return NextResponse.json({ ok: true });
});
