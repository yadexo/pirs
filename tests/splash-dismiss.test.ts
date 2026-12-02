import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dismissDurationMs } from "@/components/client-app/splash-dismiss";

describe("dismissDurationMs", () => {
  it("uses the CSS custom property's own value", () => {
    expect(dismissDurationMs("220ms")).toBe(220);
    expect(dismissDurationMs("450ms")).toBe(450);
  });

  it("falls back to 220 for anything that isn't a positive number — missing, empty, zero, negative, or garbage", () => {
    for (const raw of [null, "", "0ms", "-10ms", "not-a-number", "   "]) {
      expect(dismissDurationMs(raw)).toBe(220);
    }
  });
});

/**
 * The launch screen's guaranteed dismiss (splash-dismiss.tsx) exists
 * specifically because the fast path — Splash's own inline <script nonce> —
 * only runs when its nonce matches the CSP the browser already locked onto
 * the document, which a soft (client-side) navigation into this layout can
 * fail on some engines (see that file's own comment). A regression here
 * would bring that bug straight back with no visible diff in the component
 * that changed. No DOM harness in this project's test environment
 * (environment: "node") to render the layout and check the real DOM, so
 * this is the structural guarantee instead: the wiring itself can't go
 * missing silently.
 */
describe("the client app layout always renders both halves of the launch screen", () => {
  const layoutSource = readFileSync("app/app/[merchantSlug]/layout.tsx", "utf8");

  it("renders the fast path (the nonce'd inline script)", () => {
    expect(layoutSource).toMatch(/<Splash\b/);
  });

  it("renders the guaranteed path, independent of any nonce matching", () => {
    expect(layoutSource).toMatch(/<SplashDismiss\s*\/>/);
  });
});

/**
 * Hiding the launch screen must never take its node out of the page.
 *
 * The splash is part of the server-rendered tree React hydrates. On a phone
 * slow enough that hydration starts after the inline script's 1.5 s timeout
 * (or after `load`), a removed node was missing when React looked for it and
 * the whole page failed to hydrate: React error #418 ("HTML"), reproduced by
 * removing the node before hydration. So both halves only hide it — a class
 * for the fade, then the `hidden` attribute — and React's tree stays intact.
 */
describe("the launch screen is hidden, never removed", () => {
  const splash = readFileSync("components/client-app/splash.tsx", "utf8");
  const dismiss = readFileSync("components/client-app/splash-dismiss.tsx", "utf8");
  const css = readFileSync("app/app/[merchantSlug]/client-app.css", "utf8");

  it("neither the inline script nor the effect removes the node", () => {
    expect(splash).not.toMatch(/\.remove\(\)/);
    expect(dismiss).not.toMatch(/\.remove\(\)/);
  });

  it("both set hidden once the fade is done", () => {
    expect(splash).toMatch(/el\.hidden = true/);
    expect(dismiss).toMatch(/el\.hidden = true/);
  });

  it("hidden really hides it, despite .ca-splash setting display", () => {
    expect(css).toMatch(/\.ca-splash\[hidden\]\s*\{\s*display: none;?\s*\}/);
  });

  it("tells React the attributes the script changes are expected to differ", () => {
    expect(splash).toMatch(/<div id="ca-splash" className="ca-splash" suppressHydrationWarning/);
  });
});
