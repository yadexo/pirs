import "server-only";
import { createTranslator } from "next-intl";
import { rawDb } from "@/lib/db";
import { DEFAULT_LOCALE, asLocale, type AppLocale } from "@/lib/locale-cookie";
import en from "@/messages/en.json";
import nl from "@/messages/nl.json";

/**
 * What a client action says when it says no, in the client's own language
 * (messages/*.json, clientApp.errors).
 *
 * The client app shows an action's `error` as it comes (a toast, a line under
 * a form), so the words have to be chosen here, on the server. The language is
 * the one the app itself renders in for a signed-in client: their own saved
 * User.locale (lib/locale.ts gives it the same precedence).
 */

export type ClientErrorKey = keyof typeof en.clientApp.errors;
type Values = Record<string, string | number>;

const MESSAGES = { en, nl } as const;

/** A client's saved language. */
export async function clientLocale(userId: string): Promise<AppLocale> {
  const user = await rawDb.user.findUnique({ where: { id: userId }, select: { locale: true } });
  return asLocale(user?.locale) ?? DEFAULT_LOCALE;
}

/** The message for `key` in `locale`. */
export function clientErrorIn(locale: AppLocale, key: ClientErrorKey, values?: Values): string {
  const t = createTranslator({ locale, messages: MESSAGES[locale], namespace: "clientApp.errors" }) as unknown as (key: string, values?: Values) => string;
  return t(key, values);
}

/** The message for `key`, in this client's language. */
export async function clientErrorText(userId: string, key: ClientErrorKey, values?: Values): Promise<string> {
  return clientErrorIn(await clientLocale(userId), key, values);
}

/** `{ error }` for an action to return, in this client's language. */
export async function clientError(userId: string, key: ClientErrorKey, values?: Values): Promise<{ error: string }> {
  return { error: await clientErrorText(userId, key, values) };
}

/** What the push route says to a client and their devices (clientApp.notifications.server). */
export type ClientPushKey = keyof typeof en.clientApp.notifications.server;

/** The push route's words, in this client's language. */
export async function clientPushText(userId: string): Promise<(key: ClientPushKey, values?: Values) => string> {
  const locale = await clientLocale(userId);
  const t = createTranslator({ locale, messages: MESSAGES[locale], namespace: "clientApp.notifications.server" }) as unknown as (key: string, values?: Values) => string;
  return (key, values) => t(key, values);
}
