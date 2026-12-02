"use client";

import * as React from "react";
import { useActionState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { BlackButton } from "@/components/client-app/primitives";
import { isStandalone } from "@/components/client-app/pwa";
import { customerSignInAction, customerRegisterAction } from "@/lib/actions/auth";
import { PlatformLegalLinks } from "@/components/platform-legal-links";

const field =
  "h-14 w-full rounded-[var(--radius-tile)] bg-[var(--pill-bg)] px-4 text-[16px] outline-none placeholder:text-[var(--faint)]";

/**
 * Logged-out state. The spec asks for phone/email OTP sign-in; this build
 * reuses the existing email+password customer auth (the same backend the
 * old customer app used) rather than standing up a real OTP/SMS verification
 * flow with no provider behind it. Swapping the form fields here for an OTP
 * step later doesn't change anything downstream — the session shape is the
 * same either way.
 */
export function Onboarding({
  merchantSlug,
  merchantName,
  logoUrl,
  platformLegal,
}: {
  merchantSlug: string;
  merchantName: string;
  logoUrl: string | null;
  /** Which of the platform's privacy notice and terms exist, for the links under the form. */
  platformLegal: { privacy: boolean; terms: boolean };
}) {
  const t = useTranslations("clientApp.onboarding");
  // Clinic posters link with ?join=1: someone scanning one is usually new.
  const joining = useSearchParams().get("join") === "1";
  const [mode, setMode] = React.useState<"signin" | "register">(joining ? "register" : "signin");

  // Someone who just added the app to their Home Screen lands here, not on a
  // welcome: an installed app has its own cookie jar, so being signed in in
  // Safari counts for nothing inside it. Said plainly, that is a one-off step.
  // Left unsaid, it reads as "my account is gone".
  const [inApp, setInApp] = React.useState(false);
  React.useEffect(() => {
    setInApp(isStandalone());
  }, []);

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-8">
      {logoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logoUrl} alt={merchantName} className="h-14 w-auto object-contain" />
      ) : (
        <span className="flex h-14 w-14 items-center justify-center rounded-[var(--radius-tile)] bg-[var(--black)] text-[20px] font-bold text-white">
          {merchantName.charAt(0)}
        </span>
      )}
      <h1 className="mt-6 text-center text-[27px] font-bold leading-tight text-[var(--ink-strong)]">
        {mode === "signin" ? t("welcomeBack", { name: merchantName }) : t("join", { name: merchantName })}
      </h1>
      {inApp && <p className="mt-3 max-w-[32ch] text-center text-[14px] leading-snug text-[var(--muted)]">{t("inAppSignIn")}</p>}

      <div className="mt-8 w-full max-w-sm">
        {mode === "signin" ? <SignInForm merchantSlug={merchantSlug} /> : <RegisterForm merchantSlug={merchantSlug} />}
      </div>

      <button type="button" onClick={() => setMode(mode === "signin" ? "register" : "signin")} className="press mt-6 text-[15px] text-[var(--muted)]">
        {mode === "signin" ? (
          <>
            {t("newHere")} <span className="font-semibold text-[var(--ink)]">{t("createAccount")}</span>
          </>
        ) : (
          <>
            {t("alreadyMember")} <span className="font-semibold text-[var(--ink)]">{t("signIn")}</span>
          </>
        )}
      </button>
      <PlatformLegalLinks legal={platformLegal} className="mt-8 text-[var(--muted)]" />
    </div>
  );
}

/**
 * The page the client was asked to sign in on, path and query, so the action
 * can send them back to it (an email link to "my items", say). The server
 * only honours it inside this clinic's app (clientNext).
 */
function useHere(): string {
  const pathname = usePathname();
  const query = useSearchParams().toString();
  return query ? `${pathname}?${query}` : pathname;
}

/**
 * A form field whose value lives in state. React resets an uncontrolled form
 * once its action has run, which wiped everything typed whenever the server
 * said no; a controlled field keeps it.
 */
function useField(): { value: string; onChange: (e: React.ChangeEvent<HTMLInputElement>) => void } {
  const [value, setValue] = React.useState("");
  return { value, onChange: (e) => setValue(e.target.value) };
}

function SignInForm({ merchantSlug }: { merchantSlug: string }) {
  const t = useTranslations("clientApp.onboarding");
  const action = customerSignInAction.bind(null, merchantSlug);
  const [state, formAction, pending] = useActionState(action, undefined);
  const here = useHere();
  const email = useField();
  const password = useField();

  return (
    <form action={formAction} className="space-y-3">
      <input type="hidden" name="next" value={here} />
      <input name="email" value={email.value} onChange={email.onChange} type="email" placeholder={t("email")} autoComplete="email" required className={field} />
      <input name="password" value={password.value} onChange={password.onChange} type="password" placeholder={t("password")} autoComplete="current-password" required className={field} />
      {state?.error && <p className="text-[13px] text-[var(--danger)]">{state.error}</p>}
      <BlackButton type="submit" loading={pending} className="w-full">
        {t("signIn")}
      </BlackButton>
      <a
        href={`/forgot-password?clinic=${encodeURIComponent(merchantSlug)}`}
        style={{ display: "block", textAlign: "center", fontSize: 14, color: "var(--muted)", textDecoration: "underline", paddingTop: 4 }}
      >
        {t("forgotPassword")}
      </a>
    </form>
  );
}

function RegisterForm({ merchantSlug }: { merchantSlug: string }) {
  const t = useTranslations("clientApp.onboarding");
  const action = customerRegisterAction.bind(null, merchantSlug);
  const [state, formAction, pending] = useActionState(action, undefined);
  const here = useHere();
  const firstName = useField();
  const lastName = useField();
  const email = useField();
  const password = useField();

  return (
    <form action={formAction} className="space-y-3">
      <input type="hidden" name="next" value={here} />
      <div className="flex gap-3">
        <input name="firstName" value={firstName.value} onChange={firstName.onChange} placeholder={t("firstName")} required className={field} />
        <input name="lastName" value={lastName.value} onChange={lastName.onChange} placeholder={t("lastName")} required className={field} />
      </div>
      <input name="email" value={email.value} onChange={email.onChange} type="email" placeholder={t("email")} autoComplete="email" required className={field} />
      <input name="password" value={password.value} onChange={password.onChange} type="password" placeholder={t("password")} autoComplete="new-password" required minLength={8} className={field} />
      {state?.error && <p className="text-[13px] text-[var(--danger)]">{state.error}</p>}
      <BlackButton type="submit" loading={pending} className="w-full">
        {t("createAccount")}
      </BlackButton>
    </form>
  );
}
