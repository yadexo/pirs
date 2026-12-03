/**
 * How long the "view cart" bar stays up after an add (shell.tsx).
 *
 * The bar confirms an add, then gets out of the way: about four seconds,
 * started again by every add. A finger or the keyboard on it holds it there,
 * so it never disappears from under a tap; letting go gives it the full four
 * seconds again. The bag badge in the header is what stays.
 *
 * Plain timers and a callback, no React, so it can be tested with fake timers.
 */

export const CART_BAR_PEEK_MS = 4000;

export interface CartBarPeek {
  /** An item was just added: show the bar, and (re)start the countdown. */
  show(): void;
  /** Something is on the bar (focus, a press): keep it up. */
  hold(): void;
  /** Let go: the countdown starts again from the top. */
  release(): void;
  /** Gone at once, as when the cart opens or the client leaves Shop. */
  hide(): void;
  dispose(): void;
}

export function createCartBarPeek({ ms, onChange }: { ms: number; onChange: (shown: boolean) => void }): CartBarPeek {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let shown = false;
  let held = false;

  const set = (next: boolean) => {
    if (next === shown) return;
    shown = next;
    onChange(next);
  };
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const countdown = () => {
    stop();
    if (!held) timer = setTimeout(() => set(false), ms);
  };

  return {
    show() {
      set(true);
      countdown();
    },
    hold() {
      held = true;
      stop();
    },
    release() {
      if (!held) return;
      held = false;
      if (shown) countdown();
    },
    hide() {
      held = false;
      stop();
      set(false);
    },
    dispose() {
      stop();
    },
  };
}
