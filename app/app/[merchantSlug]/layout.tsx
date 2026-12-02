import type { Metadata, Viewport } from "next";
import { getClientAppContext } from "@/lib/client-app-context";
import { headers } from "next/headers";
import { currentClientAppPaths, getPublicClinic, shortAppName } from "@/lib/public-clinic";
import { ServiceWorker } from "@/components/client-app/pwa";
import { LaunchImageLinks, Splash } from "@/components/client-app/splash";
import { SplashDismiss } from "@/components/client-app/splash-dismiss";
import { ZoomLock } from "@/components/client-app/zoom-lock";
import { clientAppViewport } from "@/lib/client-app-viewport";
import { getClientSummary, getRewardsData } from "@/lib/client-app-data";
import { brandCssVars, brandTokens } from "@/lib/brand-tokens";
import { Onboarding } from "./onboarding";
import { ClientAppShell } from "./shell";
import "./client-app.css";
import { clientAppDescription } from "@/lib/booking-copy";
import { getTranslations } from "next-intl/server";
import { getSuspendedClinic } from "@/lib/clinic-brand";
import { UnavailableView } from "@/components/client-app/unavailable-view";
import { getPlatformLegal } from "@/lib/legal-texts";
import { legalLinkFlags } from "@/components/platform-legal-links";

type Params = { params: Promise<{ merchantSlug: string }> };

/**
 * Makes each clinic's app installable on its own: Add to Home Screen uses this
 * clinic's name and uploaded icon, and opens full-screen straight into it.
 */
export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { merchantSlug } = await params;
  const clinic = await getPublicClinic(merchantSlug);
  if (!clinic) return { robots: { index: false } };
  const { base } = await currentClientAppPaths(clinic.slug);
  const v = `?v=${clinic.version}`;
  return {
    title: clinic.name,
    description: clientAppDescription(clinic.name, clinic.inAppBookings),
    manifest: `${base}/manifest.webmanifest`,
    icons: {
      icon: [{ url: `${base}/app-icon/192.png${v}`, sizes: "192x192", type: "image/png" }],
      apple: [{ url: `${base}/app-icon/180.png${v}`, sizes: "180x180", type: "image/png" }],
    },
    appleWebApp: { capable: true, title: shortAppName(clinic.name), statusBarStyle: "default" },
    // Next only emits the modern, unprefixed `mobile-web-app-capable` for
    // appleWebApp.capable. Older iOS/Safari versions only ever honoured the
    // apple-prefixed one for full-screen "Add to Home Screen" — added
    // explicitly here so an older iPhone still gets it.
    other: { "apple-mobile-web-app-capable": "yes" },
    formatDetection: { telephone: false },
  };
}

export const viewport: Viewport = clientAppViewport;

export default async function ClientAppLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ merchantSlug: string }>;
}) {
  const { merchantSlug } = await params;
  // A suspended clinic's app says it is temporarily unavailable, in its own
  // colours, instead of the 404 below that reads as "never existed".
  const suspended = await getSuspendedClinic(merchantSlug);
  if (suspended) {
    const t = await getTranslations("clientApp.unavailable");
    return (
      <div className="client-app" style={brandCssVars(brandTokens(suspended.color)) as React.CSSProperties}>
        <UnavailableView name={suspended.name} logoUrl={suspended.logoUrl} title={t("title")} body={t("body", { name: suspended.name })} />
      </div>
    );
  }
  const ctx = await getClientAppContext(merchantSlug);
  // Every link in the app hangs off this.
  // The worker controls the whole app, home page included — the same scope the
  // installed app has, so the two can't disagree about what is inside it.
  const { base, scope } = await currentClientAppPaths(merchantSlug);
  const requestHeaders = await headers();
  const nonce = requestHeaders.get("x-nonce") ?? "";

  // The merchant's own brand colour is the only colour the client app takes
  // from configuration; everything else is the fixed monochrome palette. The
  // one hex becomes the seven brand roles here — see lib/brand-tokens.ts for
  // why a single colour cannot be used for all of them — and the roles are set
  // on the wrapper so every component below reads them as plain CSS variables.
  const style = {
    ...brandCssVars(brandTokens(ctx.merchant.accentColor)),
    "--merchant-accent": ctx.merchant.accentColor ?? undefined,
  } as React.CSSProperties;

  // Cached per request — generateMetadata above already called this once.
  const publicClinic = await getPublicClinic(merchantSlug);
  const splash = (
    <>
      <Splash name={ctx.merchant.name} logoUrl={ctx.merchant.appIconUrl} color={ctx.merchant.accentColor} background={ctx.merchant.launchBackground} nonce={nonce} />
      <SplashDismiss />
      {publicClinic && <LaunchImageLinks base={base} version={publicClinic.version} />}
    </>
  );

  if (!ctx.customerProfileId) {
    return (
      <div className="client-app" style={style}>
        {splash}
        <Onboarding
          merchantSlug={merchantSlug}
          merchantName={ctx.merchant.name}
          logoUrl={ctx.merchant.logoUrl}
          platformLegal={legalLinkFlags(await getPlatformLegal())}
        />
        <ServiceWorker scope={scope} />
        <ZoomLock />
      </div>
    );
  }

  const [summary, rewards, programme, settings] = await Promise.all([
    getClientSummary(ctx.db, ctx.customerProfileId),
    getRewardsData(ctx.db, ctx.merchant.currency),
    ctx.db.loyaltyProgramme.findFirst({ where: {}, select: { active: true, pointsPerCents: true } }),
    ctx.db.tenantSettings.findFirst({ where: {}, select: { vatRateBasisPoints: true } }),
  ]);

  // Dot on the Rewards tab when something just became affordable.
  const rewardsDot = !!summary && rewards.rewards.some((r) => r.pointsCost <= summary.loyaltyPoints);

  return (
    <div className="client-app" style={style}>
      {splash}
      <ClientAppShell
        base={base}
        merchantSlug={merchantSlug}
        merchantName={ctx.merchant.name}
        logoUrl={ctx.merchant.logoUrl}
        currency={ctx.merchant.currency}
        timeZone={ctx.merchant.timeZone}
        inAppBookings={ctx.merchant.inAppBookings}
        pointsPerCents={programme?.active ? programme.pointsPerCents : 0}
        vatRateBasisPoints={settings?.vatRateBasisPoints ?? 0}
        clientName={[summary?.firstName, summary?.lastName].filter(Boolean).join(" ")}
        clientEmail={ctx.email}
        clientPhone={summary?.phone ?? null}
        rewardsDot={rewardsDot}
      >
        {children}
      </ClientAppShell>
      <ServiceWorker scope={scope} />
      <ZoomLock />
    </div>
  );
}
