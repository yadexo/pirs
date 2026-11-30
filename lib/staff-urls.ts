import { appUrl } from "@/lib/app-url";
import { isRealProduction } from "@/lib/deploy-env";
import { ADMIN_HOST, PORTAL_HOST } from "@/lib/portal-hosts";

/**
 * Where links for clinic accounts and for platform admins open.
 *
 * In real production each has a host of its own — the clinic portal
 * (app.<root>) and the admin console (admin.<root>), from lib/portal-hosts.ts,
 * the same table the middleware routes by. They used to be `${APP_URL}/…` for
 * both, which went wrong twice: Production's APP_URL still named the old
 * domain after the move, so a new owner's welcome opened on clinic.pirs.io;
 * and an admin sent to the clinic portal cannot sign in there at all, because
 * that host's sign-in only considers clinic accounts (lib/portal-scope.ts).
 *
 * Anywhere else — staging, a developer's machine — there is one host, and
 * APP_URL is it. (tests/integration/staff-email-links.test.ts)
 */
export function clinicPortalUrl(env: NodeJS.ProcessEnv = process.env): string {
  return isRealProduction(env) ? `https://${PORTAL_HOST}` : appUrl();
}

export function adminUrl(env: NodeJS.ProcessEnv = process.env): string {
  return isRealProduction(env) ? `https://${ADMIN_HOST}` : appUrl();
}

/** The origin for an account of this role's links: the admin host for platform admins, the clinic portal for everyone else on staff. */
export function staffUrlFor(role: string, env: NodeJS.ProcessEnv = process.env): string {
  return role === "PLATFORM_ADMIN" ? adminUrl(env) : clinicPortalUrl(env);
}
