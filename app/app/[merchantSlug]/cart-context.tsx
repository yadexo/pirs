"use client";

import * as React from "react";
import { clientCartAction } from "@/lib/actions/client-app";
import { lightHaptic } from "@/lib/cart-badge";

export interface CartLine {
  id: string;
  name: string;
  imageUrl: string | null;
  quantity: number;
  unitPriceCents: number;
}

interface CartContextValue {
  count: number;
  items: CartLine[];
  open: boolean;
  openCart: () => void;
  closeCart: () => void;
  refresh: () => Promise<void>;
  /**
   * After an add: the cart is read again, the badge bounces and the phone
   * taps once. Replaces the "added to cart" toast; errors still toast.
   */
  added: () => Promise<void>;
  /** Goes up once per add, so the badge can replay its bounce. */
  bump: number;
}

const CartContext = React.createContext<CartContextValue | null>(null);

export function CartProvider({ merchantSlug, children }: { merchantSlug: string; children: React.ReactNode }) {
  const [count, setCount] = React.useState(0);
  const [items, setItems] = React.useState<CartLine[]>([]);
  const [open, setOpen] = React.useState(false);

  const refresh = React.useCallback(async () => {
    try {
      const c = await clientCartAction();
      setCount(c.count);
      setItems(c.items);
    } catch {
      /* logged-out or offline — keep the last known cart */
    }
  }, []);

  React.useEffect(() => {
    void refresh();
  }, [refresh, merchantSlug]);

  const [bump, setBump] = React.useState(0);
  const added = React.useCallback(async () => {
    await refresh();
    setBump((n) => n + 1);
    lightHaptic(typeof window === "undefined" ? undefined : window);
  }, [refresh]);

  return (
    <CartContext.Provider value={{ count, items, open, openCart: () => setOpen(true), closeCart: () => setOpen(false), refresh, added, bump }}>
      {children}
    </CartContext.Provider>
  );
}

export function useCart() {
  const ctx = React.useContext(CartContext);
  if (!ctx) throw new Error("useCart must be used within CartProvider");
  return ctx;
}
