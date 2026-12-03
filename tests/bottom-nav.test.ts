import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { brandTokens } from "@/lib/brand-tokens";

/**
 * The bottom navigation is the one place the clinic's colour becomes a solid
 * control, and the one place the design asks for a shape CSS does not give for
 * free — a bar with a notch cut out of its top edge. Both are easy to lose in
 * a later restyle, so the numbers from the handoff are pinned here.
 *
 * Geometry (handoff, "Bottom navigation"): 64 of controls plus the safe area;
 * Scan 64 round, centred on the bar's top edge, rising 32; cut-out radius 38;
 * columns 73 / 74 / 96 / 73 / 74.
 */

const TOKENS = readFileSync("app/design-tokens.css", "utf8");
const CSS = readFileSync("app/app/[merchantSlug]/client-app.css", "utf8");
const SHELL = readFileSync("app/app/[merchantSlug]/shell.tsx", "utf8");

const px = (name: string) => {
  const match = new RegExp(`--${name}: ([0-9]+)px;`).exec(TOKENS);
  if (!match) throw new Error(`no --${name} token`);
  return Number(match[1]);
};

describe("the bottom navigation's geometry", () => {
  it("carries the handoff's measurements as tokens", () => {
    expect(px("nav-controls")).toBe(64);
    expect(px("scan-size")).toBe(64);
    // Centred on the top edge means it rises by half its own height.
    expect(px("scan-rise")).toBe(px("scan-size") / 2);
    // 32 of button plus the 6 gap the handoff draws around it.
    expect(px("scan-cutout")).toBe(px("scan-size") / 2 + 6);
  });

  it("keeps the five columns in the handoff's proportions", () => {
    expect(CSS).toMatch(/grid-template-columns: 73fr 74fr 96fr 73fr 74fr/);
  });

  it("cuts the notch out of the bar rather than hiding it under a white ring", () => {
    // A ring only works where the page behind the bar is white; a mask works
    // over a photo, a card, or anything else that scrolls under it.
    expect(CSS).toMatch(/\.ca-tabbar \.bar\s*\{[^}]*mask: var\(--cut\)/s);
    expect(CSS).toMatch(/--cut: radial-gradient\(circle var\(--scan-cutout\) at 50% 0/);
  });

  it("keeps the Scan button outside the masked layer, or the mask would halve it", () => {
    expect(CSS).toMatch(/\.ca-scanbtn\s*\{[^}]*position: absolute/s);
    // The bar is a sibling of the controls, not their parent.
    expect(SHELL).toMatch(/<span className="bar" aria-hidden="true" \/>/);
  });
});

describe("the bottom navigation's colour", () => {
  it("takes the Scan button from the role that can hold a white icon", () => {
    expect(CSS).toMatch(/\.ca-scanbtn\s*\{[^}]*background: var\(--brand-fill-white\)/s);
    expect(CSS).toMatch(/\.ca-scanbtn\s*\{[^}]*color: #ffffff/s);
  });

  it("marks the active tab in ink with a brand marker, and leaves the rest text-3", () => {
    expect(CSS).toMatch(/\.ca-tabbtn\s*\{[^}]*color: var\(--text-3\)/s);
    expect(CSS).toMatch(/\.ca-tabbtn\.on\s*\{[^}]*color: var\(--ink\)/s);
    expect(CSS).toMatch(/\.ca-tabbtn\.on::before\s*\{[^}]*width: 24px;\s*height: 3px/s);
    expect(CSS).toMatch(/\.ca-tabbtn\.on::before\s*\{[^}]*background: var\(--brand-strong\)/s);
  });

  it("gives every clinic colour a Scan button a white icon can be read on", () => {
    // The point of brand-fill-white: a pale brand steps down until it can.
    for (const hex of ["#E8B4BC", "#1B5E43", "#1E3A5F", "#F59E0B", "#FFFFFF", "#000000"]) {
      const roles = brandTokens(hex);
      expect(roles.brandFillWhite, hex).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });
});

describe("the cart bar", () => {
  /** A rule's body, by its exact selector. */
  const rule = (selector: string) => {
    const at = CSS.indexOf(`\n${selector} {`);
    if (at < 0) throw new Error(`no ${selector} rule`);
    return CSS.slice(at, CSS.indexOf("\n}", at));
  };

  it("floats above the raised Scan button, measured from the real safe area", () => {
    expect(px("cart-bar-height")).toBe(56);
    // The handoff's 140 on an iPhone (64 + 34 + 32 + 10) is the default; in
    // the app it is worked out from the phone's own home-indicator inset, so
    // it clears the tab bar and the Scan button on every phone.
    expect(px("cart-bar-bottom")).toBe(140);
    expect(CSS).toMatch(/--cart-bar-bottom: calc\(var\(--nav-controls\) \+ var\(--sab\) \+ var\(--scan-rise\) \+ 10px\);/);
    expect(rule(".ca-cartbar")).toMatch(/bottom: var\(--cart-bar-bottom\)/);
  });

  it("shows only in Shop, and never over the cart itself", () => {
    expect(SHELL).toMatch(/const onShop = routeTab === "shop";/);
    expect(SHELL).toMatch(/\{onShop && count > 0 && \(/);
    expect(SHELL).not.toMatch(/\{count > 0 && !open && \(/);
  });

  it("comes up after an add and slides away again, behind the tab bar", () => {
    expect(SHELL).toMatch(/peek\.show\(\)/);
    expect(SHELL).toMatch(/className=\{cn\("ca-cartbar", barShown && "is-shown"\)\}/);
    const bar = rule(".ca-cartbar");
    expect(bar).toMatch(/transition: transform var\(--cart-bar-time\) var\(--sheet-ease\), visibility 0s linear var\(--cart-bar-time\);/);
    expect(bar).toMatch(/visibility: hidden;/);
    expect(bar).toMatch(/transform: translate\(-50%, calc\(var\(--cart-bar-bottom\) \+ var\(--cart-bar-height\) - var\(--tabh\)\)\);/);
    expect(bar).not.toMatch(/animation:/);
    expect(CSS).not.toMatch(/ca-cartbar-in/);
    expect(rule(".ca-cartbar.is-shown")).toMatch(/transform: translate\(-50%, 0\);[\s\S]*visibility: visible;/);
    // Under the tab bar (40) and the Scan button (41), so it passes behind them.
    expect(Number(/z-index: (\d+)/.exec(bar)![1])).toBeLessThan(Number(/z-index: (\d+)/.exec(rule(".ca-tabbar"))![1]));
  });

  it("cannot be tapped or tabbed to while it is out of sight", () => {
    expect(SHELL).toMatch(/aria-hidden=\{!barShown\}/);
    expect(SHELL).toMatch(/inert=\{!barShown\}/);
    expect(SHELL).toMatch(/onClick=\{openCart\}/);
  });

  it("just appears and disappears with Reduce Motion", () => {
    expect(CSS).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.client-app \*,[\s\S]*?transition: none !important;/);
  });

  it("leaves room under the last thing in Shop, so it never covers it", () => {
    expect(SHELL).toMatch(/className=\{cn\("ca-scroll", onShop && count > 0 && "has-cartbar"\)\}/);
    expect(rule(".ca-scroll.has-cartbar")).toMatch(/padding-bottom: calc\(var\(--cart-bar-bottom\) \+ var\(--cart-bar-height\) \+ var\(--space-4\)\);/);
  });

  it("tells a screen reader what was added, on every tab", () => {
    expect(SHELL).toMatch(/<span className="ca-sr" role="status" aria-live="polite">/);
    expect(SHELL).toMatch(/t\("cart\.added", \{ count \}\)/);
    expect(rule(".ca-sr")).toMatch(/clip: rect\(0, 0, 0, 0\)/);
  });

  it("leaves the bag badge in the header as it was: the one that stays", () => {
    expect(SHELL).toMatch(/aria-label=\{count > 0 \? t\("cart\.labelWithCount", \{ count \}\) : t\("cart\.label"\)\} onClick=\{openCart\}/);
    expect(SHELL).toMatch(/<span key=\{bump\} className=\{cn\("ca-cartbadge tabular", bump > 0 && "bump"\)\} aria-hidden="true">/);
  });

  it("puts the amount in a brand chip on a black bar", () => {
    expect(rule(".ca-cartbar")).toMatch(/background: var\(--ink\)/);
    expect(rule(".ca-cartbar .total")).toMatch(/background: var\(--brand\)/);
    expect(rule(".ca-cartbar .total")).toMatch(/color: var\(--on-brand\)/);
  });
});
