"use client";

import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { Icon, ToastProvider, money } from "@/components/client-app/ui";
import { BasePathProvider, ClinicTimeZoneProvider, useBasePath, useHomePath } from "./base-path";
import { isStandalone } from "@/components/client-app/pwa";
import { PaymentResult } from "./payment-result";
import { CartProvider, useCart } from "./cart-context";
import { SearchSheet } from "./search-sheet";
import { CartSheet } from "./cart-sheet";
import { InAppBookingsProvider } from "@/components/in-app-bookings";
import { clientCartExtrasAction } from "@/lib/actions/client-app";
import { cartBadgeText } from "@/lib/cart-badge";
import { CART_BAR_PEEK_MS, createCartBarPeek } from "@/lib/cart-bar-peek";

const TABS = [
  { key: "home", icon: "home" },
  { key: "shop", icon: "bag" },
  { key: "scan", icon: "scan" },
  { key: "rewards", icon: "gift" },
  { key: "profile", icon: "user" },
] as const;

/**
 * Only Shop still puts its name in the header bar. Scan, Rewards and Profile
 * open with a title of their own — the handoff draws them that way, and two
 * headings saying the same word is one more than a screen needs. The bar stays
 * for the search and cart buttons.
 */
const TITLED_TABS = new Set(["home", "shop"]);

export function ClientAppShell({
  base,
  merchantSlug,
  merchantName,
  logoUrl,
  currency,
  timeZone,
  inAppBookings,
  pointsPerCents,
  vatRateBasisPoints,
  clientName,
  clientEmail,
  clientPhone,
  rewardsDot,
  children,
}: {
  /** Where this clinic's app lives on this host — see base-path.tsx. */
  base: string;
  merchantSlug: string;
  merchantName: string;
  logoUrl: string | null;
  currency: string;
  /** The clinic's time zone, for every date and time the app prints. */
  timeZone: string;
  /** The app's own booking (Tenant.inAppBookings). */
  inAppBookings: boolean;
  /** Same rate checkout uses: points = floor(amount in cents × rate). */
  pointsPerCents: number;
  /** The VAT already inside the prices, for the "of which VAT" line. */
  vatRateBasisPoints: number;
  /** Shown back to the client at checkout, so they can check it before paying. */
  clientName: string;
  clientEmail: string | null;
  clientPhone: string | null;
  /** A reward just became affordable — surfaces a dot on the Rewards tab. */
  rewardsDot: boolean;
  children: React.ReactNode;
}) {
  return (
    <ToastProvider>
      <BasePathProvider base={base}>
        <ClinicTimeZoneProvider timeZone={timeZone}>
        <InAppBookingsProvider on={inAppBookings}>
        <CartProvider merchantSlug={merchantSlug}>
          <Frame
            merchantSlug={merchantSlug}
            merchantName={merchantName}
            logoUrl={logoUrl}
            currency={currency}
            pointsPerCents={pointsPerCents}
            vatRateBasisPoints={vatRateBasisPoints}
            clientName={clientName}
            clientEmail={clientEmail}
            clientPhone={clientPhone}
            rewardsDot={rewardsDot}
          >
            {children}
          </Frame>
        </CartProvider>
        </InAppBookingsProvider>
        </ClinicTimeZoneProvider>
      </BasePathProvider>
    </ToastProvider>
  );
}

function Frame({
  merchantSlug,
  merchantName,
  logoUrl,
  currency,
  pointsPerCents,
  vatRateBasisPoints,
  clientName,
  clientEmail,
  clientPhone,
  rewardsDot,
  children,
}: {
  merchantSlug: string;
  merchantName: string;
  logoUrl: string | null;
  currency: string;
  pointsPerCents: number;
  vatRateBasisPoints: number;
  clientName: string;
  clientEmail: string | null;
  clientPhone: string | null;
  rewardsDot: boolean;
  children: React.ReactNode;
}) {
  const t = useTranslations("clientApp");
  const pathname = usePathname();
  const router = useRouter();
  const base = useBasePath();
  const home = useHomePath();
  // A payment that redirected away comes back with ?order=…; the result is
  // shown wherever that lands, including a Safari view outside the app.
  const search = useSearchParams();
  const returnedOrder = search.get("order");
  // A bank redirect can land the client in a browser tab rather than the app
  // they installed. Checked after mount, because the server has no idea how
  // the page is being displayed.
  const [outsideApp, setOutsideApp] = React.useState(false);
  React.useEffect(() => {
    if (!returnedOrder) return;
    setOutsideApp(!isStandalone());
  }, [returnedOrder]);
  const { count, items, open, openCart, closeCart, bump } = useCart();
  // What is in the cart, VAT included. Credit and rewards are chosen inside
  // the sheet, so the bar shows the lines rather than a total it cannot know.
  const subtotal = items.reduce((sum, i) => sum + i.unitPriceCents * i.quantity, 0);
  // The member price or offer the server takes off, the same figure the cart
  // shows — so the bar and the cart's total agree (QA report X5). Credit and
  // rewards are chosen at checkout and are not in either.
  const [autoDiscountCents, setAutoDiscountCents] = React.useState(0);
  const locale = useLocale();
  React.useEffect(() => {
    if (count === 0) {
      setAutoDiscountCents(0);
      return;
    }
    let live = true;
    clientCartExtrasAction()
      .then((extras) => live && setAutoDiscountCents(extras.discount?.discountCents ?? 0))
      .catch(() => live && setAutoDiscountCents(0));
    return () => {
      live = false;
    };
  }, [count, subtotal]);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement>(null);

  const seg = pathname.slice(base.length).replace(/^\//, "").split("/")[0] ?? "";
  const routeTab = TABS.some((tab) => tab.key === seg) ? seg : "home";

  // The tapped tab lights up immediately; the page follows. Without this the
  // tab bar looked dead until the next page's data had arrived.
  const [tappedTab, setTappedTab] = React.useState<string | null>(null);
  const [, startTransition] = React.useTransition();
  React.useEffect(() => setTappedTab(null), [pathname]);

  // A new screen starts at its top. Next does this for the document on every
  // navigation, but the document no longer scrolls — .ca-scroll does — so it
  // has to be done here, at the same moments: a new path, or new search
  // params, which is how Profile switches between its sections. A layout
  // effect, so it lands after Next's own attempt (which, mid page-enter
  // animation, would leave the screen a few pixels short of the top).
  const routeKey = `${pathname}?${search.toString()}`;
  React.useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [routeKey]);
  const active = tappedTab ?? routeTab;

  // The "view cart" bar is a moment of confirmation after an add, in Shop
  // only (product and package details are sheets inside Shop). It used to sit
  // over the bottom of every screen while the cart had anything in it; the
  // bag badge in the header is what stays (lib/cart-bar-peek.ts).
  const onShop = routeTab === "shop";
  const [barShown, setBarShown] = React.useState(false);
  const peekRef = React.useRef<ReturnType<typeof createCartBarPeek> | null>(null);
  React.useEffect(() => {
    const peek = createCartBarPeek({ ms: CART_BAR_PEEK_MS, onChange: setBarShown });
    peekRef.current = peek;
    return () => peek.dispose();
  }, []);
  React.useEffect(() => {
    const peek = peekRef.current;
    if (bump > 0 && onShop && peek) peek.show();
    // Only an add brings it up; leaving Shop does not need to.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bump]);
  React.useEffect(() => {
    if (!onShop || open) peekRef.current?.hide();
  }, [onShop, open]);

  // What a screen reader hears after an add, on whichever tab it happened.
  const [addedNote, setAddedNote] = React.useState("");
  React.useEffect(() => {
    if (bump > 0) setAddedNote(t("cart.added", { count }));
    // Said once per add, with the count the add left behind.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bump]);
  const showHeader = active !== "scan";

  const hrefFor = React.useCallback((key: string) => (key === "home" ? home : `${base}/${key}`), [base, home]);

  // Load every tab ahead of time so switching is instant in production.
  React.useEffect(() => {
    for (const tab of TABS) router.prefetch(hrefFor(tab.key));
  }, [router, hrefFor]);

  function selectTab(key: string) {
    if (key === routeTab && !tappedTab) {
      scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    setTappedTab(key);
    startTransition(() => router.push(hrefFor(key)));
  }

  return (
    <div className="ca-device">
      {showHeader && (
        <header className="ca-hdr">
          <div className="row">
            <div style={{ display: "flex", alignItems: "center", minHeight: 40 }}>
              {active === "home" && logoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={logoUrl} alt={merchantName} className="ca-hlogo" />
              ) : active === "home" ? (
                <span className="ca-hlogo" style={{ background: "var(--black)", color: "var(--on-black)", display: "grid", placeItems: "center", fontWeight: 700 }}>
                  {merchantName.charAt(0)}
                </span>
              ) : (
                <h1 className="ca-htitle">{TITLED_TABS.has(active) ? t(`nav.${active}`) : ""}</h1>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button type="button" className="ca-iconbtn" aria-label={t("search")} onClick={() => setSearchOpen(true)}>
                <Icon name="search" size={26} />
              </button>
              <button type="button" className="ca-iconbtn" aria-label={count > 0 ? t("cart.labelWithCount", { count }) : t("cart.label")} onClick={openCart}>
                <Icon name="bag" size={26} />
                {/* Keyed on each add, so the bounce plays again every time
                    — this is the "added" feedback, in place of a toast. The
                    label above carries the real count; this shows 9+. */}
                {count > 0 && (
                  <span key={bump} className={cn("ca-cartbadge tabular", bump > 0 && "bump")} aria-hidden="true">
                    {cartBadgeText(count)}
                  </span>
                )}
              </button>
            </div>
          </div>
        </header>
      )}

      {/* The one thing that scrolls. The header above and the tab bar below
          stay where they are; see .ca-scroll in client-app.css for why the
          document itself must not scroll on an installed iPhone. */}
      <div ref={scrollRef} className={cn("ca-scroll", onShop && count > 0 && "has-cartbar")}>
        {children}
      </div>

      {/* Always there in Shop while the cart has items, so it can slide in and
          out; out of sight it can be neither tapped nor reached by Tab. */}
      {onShop && count > 0 && (
        <button
          type="button"
          className={cn("ca-cartbar", barShown && "is-shown")}
          aria-hidden={!barShown}
          inert={!barShown}
          onClick={openCart}
          onFocus={() => peekRef.current?.hold()}
          onBlur={() => peekRef.current?.release()}
          onPointerDown={() => peekRef.current?.hold()}
          onPointerUp={() => peekRef.current?.release()}
          onPointerCancel={() => peekRef.current?.release()}
        >
          <span className="lab">
            {t("cart.view")} <span className="count tabular">{t("cart.itemCount", { count })}</span>
          </span>
          <span className="total tabular">{money(subtotal - autoDiscountCents, currency, locale === "nl" ? "nl" : "en")}</span>
        </button>
      )}

      <span className="ca-sr" role="status" aria-live="polite">
        {addedNote}
      </span>

      <nav className="ca-tabbar" aria-label={t("ui.mainNav")}>
        {/* The white bar is its own layer: the notch is a mask, and a mask
            would cut the raised Scan button in half along with it. */}
        <span className="bar" aria-hidden="true" />
        <div className="row" role="tablist" aria-label={t("ui.mainNav")}>
          {TABS.map((tab) => {
            const on = tab.key === active;
            const label = t(`nav.${tab.key}`);
            // Scan keeps only its label in the bar; its control is the raised
            // button, which sits over the notch rather than in a column.
            if (tab.key === "scan") {
              return (
                <span key={tab.key} className={cn("ca-tabbtn", "ca-tabscan", on && "on")} aria-hidden="true">
                  <span className="tlab">{label}</span>
                </span>
              );
            }
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={on}
                aria-label={label}
                className={cn("ca-tabbtn", on && "on")}
                onClick={() => selectTab(tab.key)}
              >
                <span className="tic">
                  <Icon name={tab.icon} size={24} />
                  {tab.key === "rewards" && rewardsDot && <span className="ca-rdot" />}
                </span>
                <span className="tlab">{label}</span>
              </button>
            );
          })}
          <button
            type="button"
            role="tab"
            aria-selected={active === "scan"}
            aria-label={t("nav.scan")}
            className="ca-scanbtn"
            onClick={() => selectTab("scan")}
          >
            <Icon name="scan" size={28} />
          </button>
        </div>
      </nav>

      {returnedOrder && (
        <PaymentResult
          merchantSlug={merchantSlug}
          merchantName={merchantName}
          currency={currency}
          orderNumber={returnedOrder}
          outsideApp={outsideApp}
          onClose={() => router.replace(pathname)}
          onRetry={() => {
            router.replace(pathname);
            openCart();
          }}
        />
      )}

      <SearchSheet merchantSlug={merchantSlug} currency={currency} open={searchOpen} onClose={() => setSearchOpen(false)} />
      <CartSheet
        merchantSlug={merchantSlug}
        merchantName={merchantName}
        currency={currency}
        pointsPerCents={pointsPerCents}
        vatRateBasisPoints={vatRateBasisPoints}
        clientName={clientName}
        clientEmail={clientEmail}
        clientPhone={clientPhone}
        open={open}
        onClose={closeCart}
      />
    </div>
  );
}
