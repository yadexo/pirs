/**
 * Dates, times and numbers for the client app, formatted the same everywhere.
 *
 * Every function here pins both the locale and the time zone, and none of them
 * may be replaced by a bare toLocaleString. The page is rendered twice — once
 * on the server and once on the phone — and those two machines do not agree:
 * Node resolved toLocaleTimeString([]) to "15:00" while Chrome resolved it to
 * "03:00 PM", which React saw as a text that changed under it and threw out
 * the whole hydrated tree (#418).
 *
 * The time zone is the clinic's, not the phone's. An appointment at 15:00 is
 * at 15:00 at the clinic; a client reading the app from another country wants
 * the time they have to be there, not the time it is for them.
 */

import type { AppLocale } from "@/lib/locale-cookie";

/**
 * The formatting locale for each app language. English stays British English
 * ("22 Aug", 24-hour), Dutch is Dutch ("22 aug", "za 22 aug"). Always the
 * client's language as the server resolved it (next-intl), never the phone's
 * own setting, so the server and the phone write the same thing.
 */
export const INTL_LOCALE: Record<AppLocale, string> = { en: "en-GB", nl: "nl-NL" };

/** Used when a clinic has no time zone set. */
export const FALLBACK_TIME_ZONE = "Europe/Amsterdam";

const dayCache = new Map<string, Intl.DateTimeFormat>();
function formatter(locale: AppLocale, key: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const cacheKey = `${locale}:${key}`;
  let f = dayCache.get(cacheKey);
  if (!f) {
    f = new Intl.DateTimeFormat(INTL_LOCALE[locale], options);
    dayCache.set(cacheKey, f);
  }
  return f;
}

const zone = (timeZone?: string | null) => timeZone || FALLBACK_TIME_ZONE;

/** "22 Aug" / "22 aug": for a shelf label or an offer's end date. */
export function formatShortDay(iso: string | Date, timeZone: string | null | undefined, locale: AppLocale): string {
  const tz = zone(timeZone);
  return formatter(locale, `short:${tz}`, { day: "numeric", month: "short", timeZone: tz }).format(new Date(iso));
}

/** "22 Aug 2026" / "22 aug 2026": for anything a client may need to quote back. */
export function formatDay(iso: string | Date, timeZone: string | null | undefined, locale: AppLocale): string {
  const tz = zone(timeZone);
  return formatter(locale, `day:${tz}`, { day: "numeric", month: "short", year: "numeric", timeZone: tz }).format(new Date(iso));
}

/** "15:00", always 24-hour in both languages: the clinic's own way of writing an appointment. */
export function formatTime(iso: string | Date, timeZone: string | null | undefined, locale: AppLocale): string {
  const tz = zone(timeZone);
  return formatter(locale, `time:${tz}`, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz }).format(new Date(iso));
}

/** "Sat 22 Aug" / "za 22 aug": the label on a day in the booking picker. */
export function formatWeekday(iso: string | Date, timeZone: string | null | undefined, locale: AppLocale): string {
  const tz = zone(timeZone);
  return formatter(locale, `wd:${tz}`, { weekday: "short", day: "numeric", month: "short", timeZone: tz }).format(new Date(iso));
}

/** "1,234" / "1.234". */
export function formatNumber(value: number, locale: AppLocale): string {
  return new Intl.NumberFormat(INTL_LOCALE[locale]).format(value);
}

/* Money is formatted by money() in components/client-app/ui.tsx, with the
   same required locale. It uses "en", not "en-GB", which would write a US
   price as "US$49.00". */
