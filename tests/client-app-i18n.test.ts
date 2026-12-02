/**
 * The client app speaks the client's language: every word from next-intl
 * (messages/nl.json, messages/en.json), every amount and date in that same
 * language (review H1, H2, H3, S2, R1).
 *
 * Before this, a Dutch client saw "NOT A MEMBER", "Members pay €76.50",
 * "Popular", "Refer a friend · +100 Points" and English month names, and the
 * same screen showed "€76.50" beside "€ 126,50".
 *
 * Server helpers return data (kinds, numbers, names), never English; the
 * components word it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { money } from "@/components/client-app/ui";
import { formatDay, formatNumber, formatShortDay, formatWeekday } from "@/lib/client-format";
import { cardTag, offerLabel } from "@/lib/merchandising";
import nl from "@/messages/nl.json";
import en from "@/messages/en.json";

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? tsxFiles(p) : p.endsWith(".tsx") ? [p] : [];
  });
}

// primitives.tsx holds the first-generation components; the app renders only
// BlackButton and ClientSkeleton from it, neither of which has any words.
const FILES = [...tsxFiles("app/app/[merchantSlug]"), ...tsxFiles("components/client-app")].filter((f) => !f.endsWith("primitives.tsx"));

/** Source with comments blanked out, line numbers kept. */
const code = (f: string) =>
  readFileSync(f, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, (m, p: string) => p + " ".repeat(m.length - p.length));

function findings(): string[] {
  const out: string[] = [];
  for (const f of FILES) {
    code(f)
      .split("\n")
      .forEach((line, i) => {
        const at = `${f}:${i + 1}`;
        for (const m of line.matchAll(/\b(aria-label|title|alt|placeholder)="([^"]*[A-Za-z][^"]*)"/g)) out.push(`${at} ${m[1]}="${m[2]}"`);
        for (const m of line.matchAll(/aria-label=\{`([^`]*[A-Za-z]{2,}[^`]*)`\}/g)) out.push(`${at} aria-label={\`${m[1]}\`}`);
        for (const m of line.matchAll(/\b\w*[lL]abel = "([^"]*[A-Za-z][^"]*)"/g)) out.push(`${at} default label "${m[1]}"`);
        // A JSX text node with words in it: >Members pay<, >MEMBER<, > or <.
        for (const m of line.matchAll(/>\s*([A-Za-z][A-Za-z ,!?'’]*?)\s*</g)) if (m[1] !== "Promise") out.push(`${at} text "${m[1]}"`);
        // ...and one that starts a line of its own before an expression.
        const lead = line.match(/^\s*([A-Z][a-z]+(?: [a-z]+)*) \{/);
        if (lead) out.push(`${at} text "${lead[1]}"`);
      });
  }
  return out;
}

/** Calls of money() with fewer than three arguments: the locale left to a default. */
function moneyWithoutLocale(): string[] {
  const out: string[] = [];
  for (const f of FILES) {
    const src = code(f);
    for (const m of src.matchAll(/\bmoney\(/g)) {
      let depth = 0;
      let args = 1;
      for (const ch of src.slice(m.index! + 6)) {
        if (ch === "(" || ch === "[" || ch === "{") depth++;
        else if (ch === ")" || ch === "]" || ch === "}") {
          if (depth === 0) break;
          depth--;
        } else if (ch === "," && depth === 0) args++;
      }
      if (args < 3) out.push(`${f}: ${src.slice(m.index!, m.index! + 60).split("\n")[0]}`);
    }
  }
  return out;
}

describe("words in the client app", () => {
  it("has no hard-coded English text or screen-reader labels left", () => {
    expect(findings()).toEqual([]);
  });

  it("gets every amount in the client's language", () => {
    expect(moneyWithoutLocale()).toEqual([]);
  });

  it("has the same keys in Dutch and English", () => {
    const keys = (o: unknown, prefix = ""): string[] =>
      o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => keys(v, `${prefix}${k}.`)) : [prefix.slice(0, -1)];
    for (const ns of ["clientApp", "legal"] as const) {
      expect(keys((nl as Record<string, unknown>)[ns]).sort(), ns).toEqual(keys((en as Record<string, unknown>)[ns]).sort());
    }
  });
});

describe("one money format per language (H3)", () => {
  it("writes Dutch amounts the Dutch way and English ones the English way", () => {
    // Intl puts a no-break space after the euro sign in Dutch.
    expect(money(7650, "EUR", "nl")).toBe("€ 76,50");
    expect(money(7650, "EUR", "en")).toBe("€76.50");
    expect(money(12600, "EUR", "nl")).toBe("€ 126");
  });

  it("has no default language to fall back on", () => {
    const ui = readFileSync("components/client-app/ui.tsx", "utf8");
    expect(ui).toMatch(/export const money = \(cents: number, currency: string, locale: AppLocale\)/);
    expect(ui).toMatch(/export function useMoney\(currency: string\)/);
  });
});

describe("dates and numbers in the client's language", () => {
  const d = new Date("2026-08-22T13:00:00Z");
  it("names months and days in Dutch for a Dutch client", () => {
    expect(formatShortDay(d, "Europe/Amsterdam", "nl")).toBe("22 aug");
    expect(formatDay(d, "Europe/Amsterdam", "nl")).toBe("22 aug 2026");
    expect(formatWeekday(d, "Europe/Amsterdam", "nl")).toBe("za 22 aug");
    expect(formatNumber(1234, "nl")).toBe("1.234");
  });
  it("and in English for an English one", () => {
    expect(formatShortDay(d, "Europe/Amsterdam", "en")).toBe("22 Aug");
    expect(formatWeekday(d, "Europe/Amsterdam", "en")).toBe("Sat 22 Aug");
    expect(formatNumber(1234, "en")).toBe("1,234");
  });
});

describe("server helpers return data, not English", () => {
  it("card tags are kinds the app words itself (S2)", () => {
    expect(cardTag({ popular: true })).toEqual({ kind: "photo", badge: "popular" });
    expect(cardTag({ isNew: true })).toEqual({ kind: "photo", badge: "new" });
    expect(cardTag({ offerLabel: { percent: 20 } })).toEqual({ kind: "brand", offer: { percent: 20 } });
    expect(offerLabel(10000, 8000, "Summer")).toEqual({ percent: 20 });
    expect(offerLabel(10000, 7700, "Summer")).toEqual({ title: "Summer" });
  });

  it("no helper behind the client app writes English any more (H1, R1)", () => {
    expect(readFileSync("lib/client-app-home.ts", "utf8")).not.toMatch(/NOT A MEMBER/);
    const data = readFileSync("lib/client-app-data.ts", "utf8");
    for (const s of ["Refer a friend", "Purchase in-app", "Visit our clinic", "Review us on Google", "Birthday bonus", "Points`", " added`", " expired`"]) expect(data, s).not.toContain(s);
    expect(data).not.toMatch(/Intl\.NumberFormat\("en"/);
  });
});
