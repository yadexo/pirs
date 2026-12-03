"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { Icon, Sheet } from "@/components/client-app/ui";
import { Button } from "@/components/client-app/v2";
import { isIos, isStandalone } from "@/components/client-app/pwa";
import { clientAnswerOffersPromptAction, clientRecordNotificationPromptAction } from "@/lib/actions/client-app";
import { choosePrompt, type PromptHistory, type PromptSurface, type PushState } from "@/lib/notification-prompt";
import { useInAppBookings } from "@/components/in-app-bookings";
import { bookingKey } from "@/lib/booking-copy";
import { RESENT_AT_KEY, shouldResend, stateAfterCheck } from "@/lib/push-sync";

/**
 * Turning notifications on, and the places a client can do it: a bottom sheet
 * on their first Home visit, a smaller card that comes back after a "Not now",
 * and a row in Profile → Settings. When to show which is decided by
 * lib/notification-prompt.ts, which is pure and has its own tests.
 *
 * Permission is only ever asked for after a tap. Browsers hold it against a
 * site that asks on load — and iOS refuses outright unless the request comes
 * from a gesture inside an installed app, which is why a Safari tab reports
 * "install-first" rather than offering a button that cannot work.
 */

/** The push service wants the key as bytes, not the base64url the server sends. */
function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padded = (base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

function supported(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

async function post(action: string, extra: Record<string, unknown> = {}): Promise<{ ok: boolean; error?: string; message?: string; stored?: boolean }> {
  const res = await fetch("/api/push", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...extra }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string; stored?: boolean };
  return { ok: res.ok, error: data.error, message: data.message, stored: data.stored };
}

/** Whether the server stores this device; null when it could not be asked. */
async function storedOnServer(endpoint: string): Promise<boolean | null> {
  try {
    const res = await post("check", { endpoint });
    return res.ok && typeof res.stored === "boolean" ? res.stored : null;
  } catch {
    return null;
  }
}

/**
 * Re-sends a subscription the browser already has, at most once a day, so a
 * device the server lost is stored again (lib/push-sync.ts). Asks nothing and
 * shows nothing; any failure is left for tomorrow's attempt.
 *
 * The time is written before sending, not after: the hook runs in more than
 * one component on a page, and both would otherwise send. A failed send
 * clears it again, so the next start tries rather than waiting a day.
 */
async function resendQuietly(subscription: PushSubscription): Promise<"sent" | "skipped" | "failed"> {
  let last: number | null = null;
  try {
    const stored = window.localStorage.getItem(RESENT_AT_KEY);
    last = stored === null ? null : Number(stored);
  } catch {
    // No storage (private mode): re-sending on every start is harmless.
  }
  if (!shouldResend(last, Date.now())) return "skipped";
  const remember = (value: string | null) => {
    try {
      if (value === null) window.localStorage.removeItem(RESENT_AT_KEY);
      else window.localStorage.setItem(RESENT_AT_KEY, value);
    } catch {
      // As above.
    }
  };
  remember(String(Date.now()));
  try {
    const json = subscription.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
    const res = await post("subscribe", { endpoint: json.endpoint, keys: json.keys, quiet: true });
    if (res.ok) return "sent";
    remember(null);
  } catch {
    remember(null);
  }
  return "failed";
}

/** Where a tap happened, for the clinic's tally. */
type TapSurface = "SHEET" | "CARD" | "SETTINGS";
/** What asking the device for permission came to. */
type EnableResult = "on" | "denied" | "dismissed" | "error";

export function usePush() {
  const t = useTranslations("clientApp.notifications");
  const [state, setState] = React.useState<PushState>("loading");
  const [permission, setPermission] = React.useState<NotificationPermission | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  /** The browser had a subscription the server did not: shown as off, with a request to turn it on again. */
  const [lost, setLost] = React.useState(false);
  const keyRef = React.useRef<string | null>(null);

  const read = React.useCallback(async () => {
    // An iPhone only has push inside an installed app, so say that rather than
    // "your browser can't".
    if (isIos() && !isStandalone()) {
      setState("install-first");
      return;
    }
    if (!supported()) {
      setState("unsupported");
      return;
    }
    try {
      const res = await fetch("/api/push");
      const data = (await res.json()) as { configured: boolean; publicKey: string | null };
      if (!data.configured || !data.publicKey) {
        setState("unconfigured");
        return;
      }
      keyRef.current = data.publicKey;
    } catch {
      setState("unconfigured");
      return;
    }
    setPermission(Notification.permission);
    if (Notification.permission === "denied") {
      setState("denied");
      return;
    }
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    if (!existing || Notification.permission !== "granted") {
      setState("off");
      return;
    }
    setState("on");
    // The browser says on; the server has to have the device too, or nothing
    // arrives. A due daily re-send stores it again, which settles it;
    // otherwise ask. Not stored: off, with a request to turn it on again.
    if ((await resendQuietly(existing)) === "sent") return;
    if (stateAfterCheck(await storedOnServer(existing.endpoint)) === "off") {
      setState("off");
      setLost(true);
    }
  }, []);

  React.useEffect(() => {
    void read();
  }, [read]);

  const enable = React.useCallback(
    async (surface: TapSurface = "SETTINGS"): Promise<EnableResult> => {
      setBusy(true);
      setMessage(null);
      try {
        const answer = await Notification.requestPermission();
        setPermission(answer);
        if (answer === "denied") {
          setState("denied");
          return "denied";
        }
        // Closed without choosing: nothing was decided, so nothing changes.
        if (answer !== "granted") return "dismissed";

        const registration = await navigator.serviceWorker.ready;
        const subscription =
          (await registration.pushManager.getSubscription()) ??
          (await registration.pushManager.subscribe({
            // Required by the browser, and true here: every push shows something.
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(keyRef.current!) as BufferSource,
          }));

        const json = subscription.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
        // Turning notifications on says nothing about offers: those are a
        // separate question, asked afterwards (OffersQuestion below).
        const res = await post("subscribe", { endpoint: json.endpoint, keys: json.keys, surface });
        if (!res.ok) {
          setMessage(res.error ?? t("failed"));
          return "error";
        }
        setState("on");
        setLost(false);
        return "on";
      } catch {
        setMessage(t("deviceFailed"));
        return "error";
      } finally {
        setBusy(false);
      }
    },
    [t],
  );

  const disable = React.useCallback(async () => {
    setBusy(true);
    setMessage(null);
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        await post("unsubscribe", { endpoint: subscription.endpoint });
        await subscription.unsubscribe();
      }
      setState("off");
      setLost(false);
    } catch {
      setMessage(t("disableFailed"));
    } finally {
      setBusy(false);
    }
  }, [t]);

  const sendTest = React.useCallback(async () => {
    setBusy(true);
    setMessage(null);
    const res = await post("test");
    setMessage(res.ok ? (res.message ?? t("testSent")) : (res.error ?? t("testFailed")));
    setBusy(false);
  }, [t]);

  // A message of the hook's own (a failure, a test result) wins; otherwise a
  // device the server lost asks to be turned on again.
  return { state, permission, busy, message: message ?? (lost ? t("reconnect") : null), enable, disable, sendTest };
}

const SURFACE: Record<PromptSurface, "SHEET" | "CARD" | "SETTINGS_HELP"> = {
  sheet: "SHEET",
  card: "CARD",
  "settings-help": "SETTINGS_HELP",
};

/**
 * the offers question ("Never miss a discount: send me offers and discounts") — asked once notifications are on,
 * never before and never as part of turning them on (review N-2). Yes is the
 * only answer that writes consent; Not now (or closing it) leaves offers off
 * and waits 30 days (lib/offers-prompt.ts).
 *
 * A sheet on Home. Inline in Settings, which is already a sheet, so the
 * question sits under the switch it follows rather than on top of it.
 */
function OffersQuestion({
  merchantSlug,
  clinicName,
  inline,
  onAnswered,
}: {
  merchantSlug: string;
  clinicName: string;
  inline?: boolean;
  onAnswered: (answer: "yes" | "not-now") => void;
}) {
  const t = useTranslations("clientApp.notifications");
  const [busy, setBusy] = React.useState(false);

  const answer = async (choice: "yes" | "not-now") => {
    setBusy(true);
    try {
      await clientAnswerOffersPromptAction(merchantSlug, choice);
    } catch {
      // Not now is not worth an error; a failed Yes is simply asked again
      // next time, since nothing was stored.
    } finally {
      setBusy(false);
      onAnswered(choice);
    }
  };

  const yes = (
    <Button variant="primary" disabled={busy} onClick={() => void answer("yes")}>
      {t("offersYes")}
    </Button>
  );
  const notNow = (
    <button type="button" className="ca-offers-notnow" disabled={busy} onClick={() => void answer("not-now")}>
      {t("offersNotNow")}
    </button>
  );
  const body = t("offersBody", { name: clinicName });

  if (inline) {
    return (
      <div className="ca-offers-inline" role="group" aria-label={t("offersTitle")}>
        <p className="ca-pushcard-title">{t("offersTitle")}</p>
        <p className="ca-pushcard-body">{body}</p>
        <div className="ca-offers-actions">
          {yes}
          {notNow}
        </div>
      </div>
    );
  }
  return (
    <Sheet
      open
      onClose={() => void answer("not-now")}
      title={t("offersTitle")}
      cta={
        <div className="ca-offers-actions">
          {yes}
          {notNow}
        </div>
      }
    >
      <div className="ca-pushsheet">
        <span className="ca-pushsheet-icon" aria-hidden="true">
          <Icon name="gift" size={28} />
        </span>
        <p className="ca-pushsheet-body">{body}</p>
      </div>
    </Sheet>
  );
}

/**
 * Home: asks a client who hasn't decided to turn notifications on, in the
 * shape that fits — a sheet on the first visit in the installed app, a card
 * after that, a how-to when the device said no. Renders nothing the rest of
 * the time, and never for a client who already granted or denied the device's
 * own permission.
 *
 * Getting the app installed is the install nudge's job
 * (components/client-app/install-nudge.tsx), not this one's.
 */
export function NotificationPrompt({ merchantSlug, clinicName, history }: { merchantSlug: string; clinicName: string; history: PromptHistory }) {
  const t = useTranslations("clientApp.notifications");
  const inAppBookings = useInAppBookings();
  const { state, permission, busy, message, enable } = usePush();
  const [standalone, setStandalone] = React.useState(false);
  // Closed by the client just now. The server catches up on the next render.
  const [closed, setClosed] = React.useState(false);
  // The device just said no to the prompt we put up: say how to undo it, in place.
  const [blockedOn, setBlockedOn] = React.useState<"sheet" | "card" | null>(null);
  const [sheetReady, setSheetReady] = React.useState(false);
  // Notifications just went on and offers are undecided: ask that next, on its own.
  const [askOffers, setAskOffers] = React.useState(false);
  const reported = React.useRef(new Set<string>());

  React.useEffect(() => {
    setStandalone(isStandalone());
  }, []);

  const choice = closed ? null : choosePrompt({ state, permission, standalone, history, now: Date.now() });
  const surface = choice?.surface;
  const stage = choice?.stage ?? 0;

  const report = React.useCallback(
    (kind: "SHOWN" | "NOT_NOW" | "BLOCKED", on: PromptSurface, at: number) => {
      void clientRecordNotificationPromptAction(merchantSlug, { kind, surface: SURFACE[on], stage: at }).catch(() => {
        // The tally is a courtesy; it must never get in the client's way.
      });
    },
    [merchantSlug],
  );

  // Let the launch screen finish before a sheet comes up over it.
  const wantsSheet = surface === "sheet";
  React.useEffect(() => {
    if (!wantsSheet) return;
    const id = window.setTimeout(() => setSheetReady(true), 900);
    return () => window.clearTimeout(id);
  }, [wantsSheet]);

  // Once per step of the schedule, and only when the client could actually see it.
  React.useEffect(() => {
    if (!surface || (surface === "sheet" && !sheetReady)) return;
    const key = `${surface}:${stage}`;
    if (reported.current.has(key)) return;
    reported.current.add(key);
    report("SHOWN", surface, stage);
  }, [surface, stage, sheetReady, report]);

  const notNow = (on: PromptSurface) => {
    setClosed(true);
    report("NOT_NOW", on, stage);
  };

  const turnOn = async (on: "sheet" | "card") => {
    const result = await enable(on === "sheet" ? "SHEET" : "CARD");
    if (result === "on" && history.offersAsk) setAskOffers(true);
    if (result === "denied") {
      report("BLOCKED", on, stage);
      setBlockedOn(on);
    }
  };

  const closeHelp = () => {
    setBlockedOn(null);
    setClosed(true);
  };

  // --- the offers question, once notifications are on ---------------------
  if (askOffers) {
    return <OffersQuestion merchantSlug={merchantSlug} clinicName={clinicName} onAnswered={() => setAskOffers(false)} />;
  }

  // --- the sheet -----------------------------------------------------------
  if (blockedOn === "sheet" || (surface === "sheet" && !blockedOn)) {
    const blocked = blockedOn === "sheet";
    return (
      <Sheet
        open={blocked || sheetReady}
        onClose={blocked ? closeHelp : () => notNow("sheet")}
        title={blocked ? t("deniedTitle") : t("sheetTitle")}
        cta={
          blocked ? (
            <Button variant="primary" onClick={closeHelp}>
              {t("gotIt")}
            </Button>
          ) : (
            <div className="ca-pushsheet-actions">
              <Button variant="primary" disabled={busy} onClick={() => void turnOn("sheet")}>
                {busy ? t("working") : t("turnOn")}
              </Button>
              <Button variant="grey" disabled={busy} onClick={() => notNow("sheet")}>
                {t("notNow")}
              </Button>
            </div>
          )
        }
      >
        <div className="ca-pushsheet">
          <span className="ca-pushsheet-icon" aria-hidden="true">
            <Icon name="bell" size={28} />
          </span>
          <p className="ca-pushsheet-body">{blocked ? t("deniedSteps") : t(bookingKey("clientApp.notifications.sheetBody", inAppBookings), { name: clinicName })}</p>
          {message && (
            <p className="ca-pushsheet-note" role="alert">
              {message}
            </p>
          )}
        </div>
      </Sheet>
    );
  }

  // --- the cards -----------------------------------------------------------
  if (blockedOn === "card" || surface === "card" || surface === "settings-help") {
    const help = blockedOn === "card" || surface === "settings-help";

    const title = help ? t("deniedTitle") : t("cardTitle");
    const onClose = help ? (blockedOn ? closeHelp : () => notNow("settings-help")) : () => notNow("card");

    return (
      <div className="ca-pushcard" role="region" aria-label={title}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <p className="ca-pushcard-title">{title}</p>
          <p className="ca-pushcard-body">{help ? t("deniedSteps") : t(bookingKey("clientApp.notifications.sheetBody", inAppBookings), { name: clinicName })}</p>
          {message && (
            <p className="ca-pushcard-body" role="alert">
              {message}
            </p>
          )}
          {!help && (
            <button className="btn-black ca-pushcard-action" type="button" onClick={() => void turnOn("card")} disabled={busy}>
              {busy ? t("working") : t("turnOn")}
            </button>
          )}
        </div>
        <button type="button" className="ca-iconbtn ca-pushcard-close" aria-label={t("close")} onClick={onClose}>
          <Icon name="close" size={18} />
        </button>
      </div>
    );
  }

  return null;
}

/**
 * Profile → Settings: the switch, and a way to prove it works. Turning it on
 * asks about offers right under it, when the client hasn't decided yet.
 */
export function NotificationSettings({
  merchantSlug,
  clinicName,
  offersAsk,
  onOffersYes,
}: {
  merchantSlug: string;
  clinicName: string;
  offersAsk: boolean;
  /** The surrounding preferences form keeps its own copy of the consents. */
  onOffersYes?: () => void;
}) {
  const t = useTranslations("clientApp.notifications");
  const inAppBookings = useInAppBookings();
  const { state, busy, message, enable, disable, sendTest } = usePush();
  const [askOffers, setAskOffers] = React.useState(false);
  const [asked, setAsked] = React.useState(false);

  const turnOn = async () => {
    const result = await enable("SETTINGS");
    if (result === "on" && offersAsk && !asked) setAskOffers(true);
  };

  const explanation =
    state === "on"
      ? t(bookingKey("clientApp.notifications.settingsOn", inAppBookings))
      : state === "install-first"
        ? t("settingsInstallFirst")
        : state === "denied"
          ? t("deniedSteps")
          : state === "unsupported"
            ? t("settingsUnsupported")
            : state === "unconfigured"
              ? t("settingsUnconfigured")
              : t("settingsOff");

  return (
    <div className="ca-pushsettings">
      <div className="row">
        <div style={{ flex: 1, minWidth: 0 }}>
          <p className="ca-pushcard-title">{t("settingsTitle")}</p>
          <p className="ca-pushcard-body">{explanation}</p>
        </div>
        {(state === "off" || state === "on") && (
          <button
            type="button"
            role="switch"
            aria-checked={state === "on"}
            aria-label={t("switchLabel")}
            className={state === "on" ? "ca-switch on" : "ca-switch"}
            onClick={state === "on" ? () => void disable() : () => void turnOn()}
            disabled={busy}
          >
            <span className="knob" />
          </button>
        )}
      </div>
      {state === "on" && (
        <button type="button" className="press ca-pushtest" onClick={() => void sendTest()} disabled={busy}>
          {busy ? t("sending") : t("sendTest")}
        </button>
      )}
      {message && <p className="ca-pushcard-body">{message}</p>}
      {askOffers && state === "on" && (
        <OffersQuestion
          merchantSlug={merchantSlug}
          clinicName={clinicName}
          inline
          onAnswered={(answer) => {
            setAskOffers(false);
            setAsked(true);
            if (answer === "yes") onOffersYes?.();
          }}
        />
      )}
    </div>
  );
}
