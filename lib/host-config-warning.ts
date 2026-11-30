/**
 * Checks the host settings once at startup (instrumentation.ts), so a
 * deployment whose links would open on the wrong address says so in its first
 * log lines — not when a new clinic owner's welcome email opens on the domain
 * the platform moved off, which is how this was found.
 *
 * Real production gets an error, Vercel's Preview (staging) a warning, a
 * developer's machine nothing. What it reports are variable names and the
 * hosts they hold — public by nature, they are in DNS — and nothing that is
 * not a plain address. Every host is derived from the environment passed in,
 * the same way lib/portal-hosts.ts derives it, so the check can be run
 * against any configuration. Edge-safe, no imports.
 * (tests/host-config-warning.test.ts)
 */
export function hostConfigWarning(env: Record<string, string | undefined> = process.env): { level: "error" | "warn"; message: string } | null {
  const production = env.VERCEL_ENV === "production" || env.APP_ENV === "production";
  const preview = env.VERCEL_ENV === "preview";
  if (!production && !preview) return null;

  const problems: string[] = [];
  const root = host(env.NEXT_PUBLIC_ROOT_DOMAIN) || "deza.ai";
  const legacy = host(env.LEGACY_ROOT_DOMAIN);
  const portal = host(env.CLINIC_HOST) || `app.${root}`;
  const admin = host(env.ADMIN_HOST) || `admin.${root}`;
  const client = host(env.NEXT_PUBLIC_CLIENT_HOST) || `login.${root}`;
  const onRoot = (h: string) => h === root || h.endsWith(`.${root}`);

  if (legacy && root === legacy) problems.push(`NEXT_PUBLIC_ROOT_DOMAIN is ${shown(root)}, the old domain set in LEGACY_ROOT_DOMAIN`);

  for (const [name, value] of [["CLINIC_HOST", env.CLINIC_HOST], ["ADMIN_HOST", env.ADMIN_HOST], ["NEXT_PUBLIC_CLIENT_HOST", env.NEXT_PUBLIC_CLIENT_HOST]] as const) {
    const h = host(value);
    if (h && !onRoot(h)) problems.push(`${name} is ${shown(h)}, which is not on ${root} (leave it unset)`);
  }
  if (portal === admin) problems.push(`ADMIN_HOST and CLINIC_HOST are the same host, ${shown(portal)}; admins could not sign in`);
  if (client === portal || client === admin) problems.push(`NEXT_PUBLIC_CLIENT_HOST is the same host as the ${client === portal ? "clinic portal" : "admin console"}, ${shown(client)}`);

  // APP_URL: the clinic portal in production, the one staging host on Preview.
  const app = origin("APP_URL", env.APP_URL, problems);
  if (app === undefined) problems.push("APP_URL is not set");
  else if (app) {
    if (production && app !== portal) problems.push(`APP_URL is https://${shown(app)}, expected https://${portal}`);
    else if (!production && !onRoot(app)) problems.push(`APP_URL is https://${shown(app)}, which is not on ${root}`);
  }

  // CLIENT_APP_URL: the client host in production; unset on Preview, where
  // the short /<clinic> links it switches on do not resolve.
  if (preview && !production) {
    if (env.CLIENT_APP_URL?.trim()) problems.push("CLIENT_APP_URL is set; on Preview it must be unset");
  } else {
    const clientApp = origin("CLIENT_APP_URL", env.CLIENT_APP_URL, problems);
    if (clientApp === undefined) problems.push(`CLIENT_APP_URL is not set; set it to https://${client}`);
    else if (clientApp && clientApp !== client) problems.push(`CLIENT_APP_URL is https://${shown(clientApp)}, expected https://${client}`);
  }

  if (problems.length === 0) return null;
  return {
    level: production ? "error" : "warn",
    message: `[hosts] Links in emails and redirects may open on the wrong address: ${problems.join("; ")}. Fix it in the environment variables and redeploy.`,
  };
}

/** A host as lib/portal-hosts.ts normalises it: lowercase, no port, no trailing dot. */
function host(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

/** Only something that looks like a plain host is repeated back; anything else is described, not echoed. */
function shown(h: string): string {
  return /^[a-z0-9.-]{1,100}$/.test(h) ? h : "(something that is not a plain host)";
}

/**
 * The host of an origin-only https URL, "" when it has a problem (already
 * recorded), undefined when unset.
 */
function origin(name: string, value: string | undefined, problems: string[]): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (/^["'\s]|["'\s]$/.test(value)) {
    problems.push(`${name} has quotes or spaces around it; enter the bare address`);
    return "";
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`${name} is not a web address`);
    return "";
  }
  if (url.protocol !== "https:") {
    problems.push(`${name} must start with https://`);
    return "";
  }
  if (url.username || url.password) {
    problems.push(`${name} has a user name or password in it; enter just https:// and the host`);
    return "";
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    problems.push(`${name} has a path (${shown(url.hostname)} plus more); it must be just https:// and the host`);
    return "";
  }
  return host(url.host);
}
