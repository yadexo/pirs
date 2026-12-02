/**
 * Adding to the cart says so on the cart icon, not in a toast over the
 * screen: the badge counts up (to "9+"), bounces once, and the phone taps
 * where it can. Toasts stay for errors only (lib/cart-badge.ts,
 * app/app/[merchantSlug]/cart-context.tsx, shell.tsx).
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { cartBadgeText, lightHaptic } from "@/lib/cart-badge";
import nl from "@/messages/nl.json";
import en from "@/messages/en.json";

const CSS = readFileSync("app/app/[merchantSlug]/client-app.css", "utf8");
const SHELL = readFileSync("app/app/[merchantSlug]/shell.tsx", "utf8");
const HOME = readFileSync("app/app/[merchantSlug]/home-view.tsx", "utf8");
const SHOP = readFileSync("app/app/[merchantSlug]/shop/shop-view.tsx", "utf8");

describe("the cart badge", () => {
  it("shows the count up to 9, then 9+", () => {
    expect(cartBadgeText(1)).toBe("1");
    expect(cartBadgeText(9)).toBe("9");
    expect(cartBadgeText(10)).toBe("9+");
    expect(cartBadgeText(140)).toBe("9+");
  });

  it("replays its bounce on every add, and gives screen readers the real count", () => {
    expect(SHELL).toMatch(/key=\{bump\}/);
    expect(SHELL).toMatch(/bump > 0 && "bump"/);
    expect(SHELL).toMatch(/cartBadgeText\(count\)/);
    expect(SHELL).toMatch(/t\("cart\.labelWithCount", \{ count \}\)/);
    for (const messages of [nl, en]) expect((messages.clientApp.cart as unknown as Record<string, string>).labelWithCount).toContain("#");
  });

  it("bounces with transform only, and not at all for reduced motion", () => {
    expect(CSS).toMatch(/\.ca-cartbadge\.bump\s*\{[^}]*animation: ca-badge-bounce/s);
    const keyframes = CSS.match(/@keyframes ca-badge-bounce\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(keyframes).toMatch(/transform/);
    expect(keyframes).not.toMatch(/(top|left|width|height|margin):/);
    // The blanket rule for the whole client app, which the badge sits inside.
    expect(CSS).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.client-app \*,[\s\S]*?animation: none !important/);
  });
});

describe("adding to the cart", () => {
  it("no longer shows a toast when it works, and still does when it fails", () => {
    for (const view of [HOME, SHOP]) {
      expect(view).not.toMatch(/addedToCart/);
      expect(view).toMatch(/await added\(\)/);
      expect(view).toMatch(/toast\((res|result)\.error\)/);
    }
    for (const messages of [nl, en]) expect((messages.clientApp as Record<string, unknown>).addedToCart).toBeUndefined();
  });
});

describe("the haptic", () => {
  const win = (reduced: boolean, vibrate?: (n: number) => boolean) => ({
    navigator: vibrate ? { vibrate } : {},
    matchMedia: () => ({ matches: reduced }),
  });

  it("taps once, briefly, where the browser can vibrate", () => {
    const vibrate = vi.fn(() => true);
    lightHaptic(win(false, vibrate));
    expect(vibrate).toHaveBeenCalledWith(10);
  });

  it("does nothing on a phone without vibration (every iPhone), on the server, or for reduced motion", () => {
    expect(() => lightHaptic(win(false))).not.toThrow();
    expect(() => lightHaptic(undefined)).not.toThrow();
    const vibrate = vi.fn(() => true);
    lightHaptic(win(true, vibrate));
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("does not throw when the browser refuses", () => {
    expect(() =>
      lightHaptic(
        win(false, () => {
          throw new Error("blocked");
        }),
      ),
    ).not.toThrow();
  });
});
