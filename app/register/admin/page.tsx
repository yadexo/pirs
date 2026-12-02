import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { rawDb } from "@/lib/db";
import { registrationEnabled, setPasswordDirectly } from "@/lib/registration-code";
import { resolveLocale } from "@/lib/locale";
import { GuestLocaleSwitcher } from "@/components/auth/guest-locale-switcher";
import { PlatformLegalLinks, legalLinkFlags } from "@/components/platform-legal-links";
import { getPlatformLegal } from "@/lib/legal-texts";
import { RegisterAdminForm } from "./register-admin-form";

/**
 * Registering a platform admin, reached from the admin login page.
 *
 * Closed unless REGISTRATION_CODE is set — a 404, not a message. The new admin
 * sees every clinic, the same as every platform admin does today, sets their
 * own password from a one-time link, and is made to set up two-factor before
 * the console will show them anything.
 */
export default async function RegisterAdminPage() {
  if (!registrationEnabled()) notFound();

  const t = await getTranslations("register.admin");
  // Same reason as the clinic page: no emailed link to promise in this mode.
  const choosePassword = setPasswordDirectly();
  const locale = await resolveLocale();
  const legalFlags = legalLinkFlags(await getPlatformLegal());
  const agency = await rawDb.agencySettings.findFirst({ select: { name: true } });

  return (
    <main className="flex min-h-screen items-center justify-center bg-app p-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-sm font-semibold text-white">
            {(agency?.name ?? "D").charAt(0)}
          </span>
          <span className="text-[15px] font-semibold">{agency?.name ?? "Deza"}</span>
        </div>

        <div className="rounded-card border border-border bg-surface p-6 shadow-card">
          <p className="text-[11px] font-medium uppercase tracking-wide" style={{ color: "var(--accent-purple)" }}>
            {t("section")}
          </p>
          <h1 className="mt-1 text-[18px] font-semibold">{t("title")}</h1>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-muted">{t(choosePassword ? "subtitleDirect" : "subtitle")}</p>
          <div className="mt-5">
            <RegisterAdminForm choosePassword={choosePassword} />
          </div>
        </div>

        <p className="mt-4 text-center text-[12.5px] text-ink-muted">
          <Link href={`/login?next=${encodeURIComponent("/agency")}`} className="underline underline-offset-2">
            {t("haveAnAccount")}
          </Link>
        </p>
        <GuestLocaleSwitcher locale={locale} path="/register/admin" />
        <PlatformLegalLinks legal={legalFlags} className="mt-3 text-ink-muted" />
      </div>
    </main>
  );
}
