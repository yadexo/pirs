"use server";

import { z } from "zod";
import { AuthError } from "next-auth";
import { getTranslations } from "next-intl/server";
import { signIn } from "@/auth";
import { clientSignIn } from "@/client-auth";
import { rawDb } from "@/lib/db";
import { TWO_FACTOR_REQUIRED_MESSAGE, INVALID_TWO_FACTOR_CODE_MESSAGE, RATE_LIMITED_MESSAGE_PREFIX } from "@/lib/auth-credentials";
import { hashPassword, spendPasswordCheck } from "@/lib/password";
import { rateLimit, retryAfterParts } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request-ip";
import { resolveDestination, canReach, safeNext, clientNext } from "@/lib/login-destination";
import { audienceFor, chooseAccount, isPortal, portalRoles, slugFromNext, type Portal } from "@/lib/portal-scope";
import { recordActivity } from "@/lib/activity";
import { currentClientBasePath } from "@/lib/public-clinic";
import { getTenantDb } from "@/lib/tenant-db";
import { clinicAppOrigin, clinicAppUrl } from "@/lib/clinic-app-link";
import { getEmailProvider } from "@/lib/providers/notifications";
import { logEmailSend } from "@/lib/emails/send-log";
import { senderFor } from "@/lib/emails/sender";
import { accountExistsEmail, welcomeClientEmail } from "@/lib/emails/templates";
import { resolveLocale } from "@/lib/locale";
import { arg, args, INVALID_REQUEST, validArgs } from "@/lib/action-args";

export type ActionResult = { error: string } | never;

type SignInOutcome = { error: string } | { needsTwoFactor: true } | void;

// @auth/core's AuthError constructor unconditionally appends this to
// `.message` (see node_modules/@auth/core/errors.js), including when no
// message was given at all — so a bare CredentialsSignin's `.message` is
// just this suffix with no leading text, and ours never otherwise equals
// what we threw. Strip it before comparing or displaying, or the doc link
// leaks into the UI as the shown error text.
const AUTHJS_SUFFIX = /\.?\s*Read more at https:\/\/errors\.authjs\.dev\S*$/;
function cleanAuthErrorMessage(raw: string): string {
  return raw.replace(AUTHJS_SUFFIX, "").trim();
}

async function signInOrError(params: Record<string, string>, redirectTo: string, audience: "staff" | "client"): Promise<SignInOutcome> {
  try {
    await (audience === "client" ? clientSignIn : signIn)("credentials", { ...params, redirectTo });
  } catch (err) {
    if (err instanceof AuthError) {
      // Checked by message, not `instanceof TwoFactorRequiredSignIn` —
      // Next bundles the route handler (where authorize() throws) and this
      // server action separately, so a locally-defined subclass thrown over
      // there fails `instanceof` against the class imported here even
      // though it's structurally the same error. `.message` is a plain
      // string and survives the bundle split; `AuthError` itself is safe to
      // check because it's imported from the shared "next-auth" package.
      const message = cleanAuthErrorMessage(err.message);
      if (message === TWO_FACTOR_REQUIRED_MESSAGE) return { needsTwoFactor: true };
      const t = await getTranslations("auth");
      // Rate-limit and wrong-code failures carry their own signal (sentinels
      // from lib/auth-credentials.ts, translated here rather than there —
      // see that file's comment on why); a wrong password never does, and
      // stays generic on purpose — a different message would say which part
      // was wrong.
      if (message === INVALID_TWO_FACTOR_CODE_MESSAGE) return { error: t("twoFactor.wrongCode") };
      if (message.startsWith(RATE_LIMITED_MESSAGE_PREFIX)) {
        const { unit, count } = retryAfterParts(Number(message.slice(RATE_LIMITED_MESSAGE_PREFIX.length)));
        const time = unit === "minute" ? t("retryAfter.minutes", { count }) : t("retryAfter.seconds", { count });
        return { error: t("tooManySignInAttempts", { time }) };
      }
      return { error: message || t("invalidCredentials") };
    }
    throw err; // NEXT_REDIRECT on success — must propagate uncaught
  }
}

export async function customerSignInAction(tenantSlug: string, _prevState: unknown, formData: FormData) {
  if (!validArgs(args([arg.slug, arg.prevState, arg.formData]), [tenantSlug, _prevState, formData])) return { error: INVALID_REQUEST };
  const email = String(formData.get("email") ?? "");
  const password = String(formData.get("password") ?? "");
  // `next` is form input: where the client was when asked to sign in (an
  // email link, say). Only a path inside this clinic's app counts; anything
  // else is the app's home.
  const next = clientNext(await currentClientBasePath(tenantSlug), String(formData.get("next") ?? ""));
  if (!email || !password) return { error: (await getTranslations("auth"))("emailPasswordRequired") };
  const result = await signInOrError({ portal: "customer", tenantSlug, email, password }, next, "client");
  // Clients are never asked to set up 2FA — CUSTOMER accounts never have a
  // confirmed one for authorizeCredentials to find — so this never actually
  // happens. Narrows the return type back to what this door has always had,
  // rather than leaking the staff-login-only "needsTwoFactor" shape here.
  return result && "needsTwoFactor" in result ? { error: (await getTranslations("auth"))("invalidCredentials") } : result;
}

/**
 * The sign-in used by /login, for whichever of the doors that page was opened
 * at — admin, clinic, a clinic's client app, or the staff fallback where the
 * host identifies no surface (lib/portal-scope.ts). The door decides which
 * accounts are even looked at, so one address holding a platform admin, a
 * clinic owner and a client account signs in correctly at each of them.
 *
 * The door travels on the form, which is safe because it only ever *narrows*
 * the lookup: naming a door you hold no account at finds nothing and fails the
 * same way a wrong password does. The page sets it from the host, which the
 * visitor does not choose.
 */
export async function unifiedSignInAction(_prevState: unknown, formData: FormData) {
  if (!validArgs(args([arg.prevState, arg.formData]), [_prevState, formData])) return { error: INVALID_REQUEST };
  const email = String(formData.get("email") ?? "");
  const password = String(formData.get("password") ?? "");
  // Present only on the form's second step — see LoginForm. Absent, the
  // first attempt either succeeds outright (no 2FA on this account) or comes
  // back asking for one (TwoFactorRequiredSignIn, lib/auth-credentials.ts).
  const totpCode = String(formData.get("totpCode") ?? "").trim();
  if (!email || !password) return { error: (await getTranslations("auth"))("emailPasswordRequired") };

  const next = String(formData.get("next") ?? "") || null;
  const raw = formData.get("portal");
  const requested: Portal = isPortal(raw) ? raw : "staff";
  // A client door is only a client door with a clinic: the slug comes from the
  // destination the page carried, the same place openedDoor() read it from.
  const tenantSlug = requested === "customer" ? slugFromNext(safeNext(next ?? undefined)) : null;
  const portal: Portal = requested === "customer" && !tenantSlug ? "staff" : requested;

  const matches = await rawDb.user.findMany({
    where: { email: email.toLowerCase(), role: { in: portalRoles(portal) }, ...(tenantSlug ? { tenant: { slug: tenantSlug } } : {}) },
    select: { role: true, tenantId: true, tenant: { select: { slug: true } } },
    take: 5,
  });
  const chosen = chooseAccount(matches, portal);
  let destination: string;
  if ("account" in chosen) {
    const { role, tenantId, tenant } = chosen.account;
    const actor = { role, tenantId, tenantSlug: tenant?.slug ?? null };
    // Signing in at a door this account cannot open — say so, rather than
    // dropping them into a different portal — a clinic admin who signs in at the
    // Admin door used to land silently in the clinic UI. Bounce back to the same door, where the page explains it.
    // Checked only after the password succeeds, so it cannot be used to
    // discover which addresses exist or what role they hold.
    destination = canReach(actor, next) ? resolveDestination(actor, next) : `/login?next=${encodeURIComponent(next!)}`;
  } else {
    // No single account of this door's kind — unknown address, or an ambiguous
    // one. The sign-in is still attempted so the failure reads the same either
    // way rather than leaking which addresses exist, and this is only where it
    // would have gone. An ambiguous address is not logged here either:
    // authorizeCredentials refuses it and writes the one line.
    destination = tenantSlug ? await currentClientBasePath(tenantSlug) : portal === "admin" ? "/agency" : "/login";
  }

  return signInOrError(
    {
      portal,
      email,
      password,
      ...(tenantSlug ? { tenantSlug } : {}),
      ...(totpCode ? { totpCode } : {}),
    },
    destination,
    audienceFor(portal),
  );
}

const registerSchema = z.object({
  firstName: z.string().min(1, "firstNameRequired").max(80),
  lastName: z.string().min(1, "lastNameRequired").max(80),
  email: z.string().email("enterValidEmail"),
  phone: z.string().max(30).optional(),
  password: z.string().min(8, "useAtLeastChars"),
  marketingConsent: z.boolean().optional(),
}).strict();

/** The keys registerSchema answers with (messages/*.json, auth.*). */
const REGISTER_MESSAGES = ["firstNameRequired", "lastNameRequired", "enterValidEmail", "useAtLeastChars"] as const;
const isRegisterMessage = (k: string | undefined): k is (typeof REGISTER_MESSAGES)[number] => (REGISTER_MESSAGES as readonly (string | undefined)[]).includes(k);

/*
 * auth.signUpRefused is the one answer whenever sign-up cannot go ahead for a
 * reason we will not name. It reads sensibly to the person it is true for, and
 * tells nobody else which addresses have accounts.
 */

/**
 * Emails someone that their address was used on the sign-up form.
 *
 * At most once a day per address and clinic: the form can be submitted by
 * anyone, and this must not become a way to fill a stranger's inbox. A failure
 * to send is logged and swallowed — the visitor is told the same thing either
 * way, which is the point.
 */
async function tellExistingClient(params: {
  tenantSlug: string;
  tenant: { id: string; name: string; branding: { businessName: string | null; logoUrl: string | null; primaryColor: string | null } | null };
  userId: string;
  email: string;
}): Promise<void> {
  const { tenantSlug, tenant, userId, email } = params;
  try {
    const { ok } = await rateLimit(`register-exists:${tenant.id}:${email}`, 1, 24 * 60 * 60 * 1000);
    if (!ok) return;
    const [account, openAppUrl, origin] = await Promise.all([
      rawDb.user.findUnique({ where: { id: userId }, select: { locale: true, customerProfile: { select: { firstName: true } } } }),
      clinicAppUrl(tenantSlug),
      // The origin this clinic's clients actually use — its own domain when it has one.
      clinicAppOrigin(tenantSlug),
    ]);
    const clinicName = tenant.branding?.businessName ?? tenant.name;
    const template = accountExistsEmail({
      branding: { name: clinicName, logoUrl: tenant.branding?.logoUrl ?? null, color: tenant.branding?.primaryColor ?? null },
      firstName: account?.customerProfile?.firstName ?? null,
      openAppUrl,
      // The same page the app's own "forgot password" link opens; no token is
      // minted here, so this email cannot be used to take anything over.
      resetUrl: `${origin}/forgot-password?clinic=${encodeURIComponent(tenantSlug)}`,
      locale: account?.locale === "en" ? "en" : "nl",
    });
    logEmailSend("account_exists", await getEmailProvider().send({ to: email, subject: template.subject, body: template.text, html: template.html, from: senderFor(clinicName) }));
  } catch (err) {
    console.error("[register] existing-account notice not sent:", err instanceof Error ? err.message : err);
  }
}

export async function customerRegisterAction(tenantSlug: string, _prevState: unknown, formData: FormData) {
  if (!validArgs(args([arg.slug, arg.prevState, arg.formData]), [tenantSlug, _prevState, formData])) return { error: INVALID_REQUEST };
  const parsed = registerSchema.safeParse({
    firstName: formData.get("firstName"),
    lastName: formData.get("lastName"),
    email: formData.get("email"),
    phone: formData.get("phone") || undefined,
    password: formData.get("password"),
    marketingConsent: formData.get("marketingConsent") === "on",
  });
  if (!parsed.success) {
    // The schema's messages are keys in messages/*.json (auth.*): the answer
    // comes in the language the sign-up page was shown in.
    const t = await getTranslations("auth");
    const key = parsed.error.issues[0]?.message;
    return { error: isRegisterMessage(key) ? t(key, { min: 8 }) : t("enterCredentials") };
  }
  const { firstName, lastName, email, phone, password, marketingConsent } = parsed.data;

  const ip = await clientIp();
  const [byAccount, byIp] = await Promise.all([
    rateLimit(`register:${tenantSlug}:${email.toLowerCase()}`, 5, 15 * 60 * 1000),
    rateLimit(`register:ip:${ip}`, 20, 15 * 60 * 1000),
  ]);
  const limited = !byAccount.ok ? byAccount : !byIp.ok ? byIp : null;
  if (limited) {
    const t = await getTranslations("auth");
    const { unit, count } = retryAfterParts(limited.retryAfterMs);
    const time = unit === "minute" ? t("retryAfter.minutes", { count }) : t("retryAfter.seconds", { count });
    return { error: t("tooManyAttempts", { time }) };
  }

  const tenant = await rawDb.tenant.findUnique({
    where: { slug: tenantSlug },
    include: { branding: { select: { businessName: true, logoUrl: true, primaryColor: true } } },
  });
  if (!tenant || tenant.status !== "ACTIVE") return { error: (await getTranslations("auth"))("clinicUnavailable") };

  const existing = await rawDb.user.findFirst({
    where: { tenantId: tenant.id, email: email.toLowerCase(), role: "CUSTOMER" },
  });
  if (existing) {
    // The form does not say the address is taken: that answered, for anyone
    // who asked, whether a given person is a client of this clinic
    // (docs/security/review-2026-11.md, A-4). The owner of the address is told
    // instead, by email, with the way back in.
    //
    // This narrows the leak rather than closing it. A new address is signed in
    // on the spot and this one is not, so the two outcomes still differ; only
    // verifying the address before the account exists removes that (A-6).
    await tellExistingClient({ tenantSlug, tenant, userId: existing.id, email: email.toLowerCase() });
    // The same work a real sign-up does, so the clock says no more than the text.
    await spendPasswordCheck(password);
    return { error: (await getTranslations("auth"))("signUpRefused") };
  }

  const passwordHash = await hashPassword(password);

  const created = await rawDb.user.create({
    select: { customerProfile: { select: { id: true } } },
    data: {
      tenantId: tenant.id,
      email: email.toLowerCase(),
      passwordHash,
      role: "CUSTOMER",
      customerProfile: {
        create: {
          tenantId: tenant.id,
          firstName,
          lastName,
          phone,
          marketingConsent: !!marketingConsent,
          emailConsent: true,
        },
      },
    },
  });

  await recordActivity(getTenantDb(tenant.id), {
    type: "SIGNUP",
    customerProfileId: created.customerProfile?.id,
    summary: "Joined the app",
  });

  const clinicName = tenant.branding?.businessName ?? tenant.name;
  // No User.locale yet (the account was just created) — resolveLocale() falls
  // through to the same cookie/clinic-default the sign-up page itself just
  // rendered with, so the welcome email matches what they were looking at.
  const locale = await resolveLocale();
  const template = welcomeClientEmail({
    branding: { name: clinicName, logoUrl: tenant.branding?.logoUrl ?? null, color: tenant.branding?.primaryColor ?? null },
    firstName,
    openAppUrl: await clinicAppUrl(tenantSlug),
    locale,
    inAppBookings: tenant.inAppBookings,
  });
  await getEmailProvider()
    .send({ to: email, subject: template.subject, body: template.text, html: template.html, from: senderFor(clinicName) })
    .then((result) => logEmailSend("welcome_client", result))
    .catch((err) => console.error("[register] welcome email not sent:", err instanceof Error ? err.message : err));

  const next = clientNext(await currentClientBasePath(tenantSlug), String(formData.get("next") ?? ""));
  const result = await signInOrError({ portal: "customer", tenantSlug, email, password }, next, "client");
  // See the identical narrowing in customerSignInAction above — clients
  // never have a confirmed 2FA secret, so this branch is unreachable, but
  // the return type doesn't know that on its own.
  return result && "needsTwoFactor" in result ? { error: (await getTranslations("auth"))("signUpTrySignIn") } : result;
}
