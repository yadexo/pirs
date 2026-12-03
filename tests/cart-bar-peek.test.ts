/**
 * The cart bar shows for a moment after an add, then goes (lib/cart-bar-peek.ts).
 *
 * It used to stay on screen for as long as the cart had anything in it,
 * covering the last thing on the page. Now it confirms an add for about four
 * seconds; another add starts the four seconds again, and a finger or the
 * keyboard on the bar keeps it there until they let go.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { CART_BAR_PEEK_MS, createCartBarPeek } from "@/lib/cart-bar-peek";

describe("the cart bar's moment on screen", () => {
  let shown: boolean;
  let peek: ReturnType<typeof createCartBarPeek>;

  beforeEach(() => {
    vi.useFakeTimers();
    shown = false;
    peek = createCartBarPeek({ ms: CART_BAR_PEEK_MS, onChange: (v) => (shown = v) });
  });
  afterEach(() => {
    peek.dispose();
    vi.useRealTimers();
  });

  it("lasts about four seconds", () => {
    expect(CART_BAR_PEEK_MS).toBe(4000);
  });

  it("shows on an add and hides four seconds later", () => {
    peek.show();
    expect(shown).toBe(true);
    vi.advanceTimersByTime(3999);
    expect(shown).toBe(true);
    vi.advanceTimersByTime(1);
    expect(shown).toBe(false);
  });

  it("starts the four seconds again on another add", () => {
    peek.show();
    vi.advanceTimersByTime(3000);
    peek.show();
    vi.advanceTimersByTime(3999);
    expect(shown).toBe(true);
    vi.advanceTimersByTime(1);
    expect(shown).toBe(false);
  });

  it("stays while held, and gives four more seconds once let go", () => {
    peek.show();
    vi.advanceTimersByTime(2000);
    peek.hold();
    vi.advanceTimersByTime(10_000);
    expect(shown).toBe(true);
    peek.release();
    vi.advanceTimersByTime(3999);
    expect(shown).toBe(true);
    vi.advanceTimersByTime(1);
    expect(shown).toBe(false);
  });

  it("hides at once when told to, and a later timer does not bring it back", () => {
    peek.show();
    peek.hide();
    expect(shown).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(shown).toBe(false);
  });

  it("does nothing on release when it was not held", () => {
    peek.release();
    expect(shown).toBe(false);
  });
});
