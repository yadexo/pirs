/**
 * What the cart icon shows after something is added, instead of a toast
 * over the screen (app/app/[merchantSlug]/shell.tsx, tests/cart-feedback.test.ts).
 */

/** The badge's text: the count, or "9+" once it no longer fits. */
export function cartBadgeText(count: number): string {
  return count > 9 ? "9+" : String(count);
}

/**
 * A short tap of the phone, where the browser can do one. Android can; an
 * iPhone has no web vibration at all, so there it does nothing. Skipped for
 * anyone who asked for reduced motion.
 */
export function lightHaptic(win: { navigator?: { vibrate?: (pattern: number) => boolean }; matchMedia?: (query: string) => { matches: boolean } } | undefined): void {
  if (!win || typeof win.navigator?.vibrate !== "function") return;
  if (win.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  try {
    win.navigator.vibrate(10);
  } catch {
    // A browser that refuses (no user gesture, a policy) simply doesn't buzz.
  }
}
