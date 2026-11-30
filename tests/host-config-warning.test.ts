/**
 * A deployment whose host variables point somewhere wrong says so at startup.
 *
 * Production's APP_URL still named clinic.pirs.io after the move to deza.ai,
 * and nothing said so until a new clinic owner's welcome email opened there.
 * The check names the variable, what it holds and what it should hold — hosts
 * are public, so showing them gives nothing away — the same way
 * lib/email-config-warning.ts does for email.
 */
import { describe, it, expect } from "vitest";
import { hostConfigWarning } from "@/lib/host-config-warning";

const PROD_OK = {
  VERCEL_ENV: "production",
  NEXT_PUBLIC_ROOT_DOMAIN: "deza.ai",
  APP_URL: "https://app.deza.ai",
  CLIENT_APP_URL: "https://login.deza.ai",
};
const STAGING_OK = { VERCEL_ENV: "preview", NEXT_PUBLIC_ROOT_DOMAIN: "deza.ai", APP_URL: "https://staging.deza.ai" };

const check = (env: Record<string, string | undefined>) => hostConfigWarning(env);

describe("the host configuration check", () => {
  it("is silent for a correct production and a correct staging setup, and on a developer's machine", () => {
    expect(check(PROD_OK)).toBeNull();
    expect(check({ ...PROD_OK, CLINIC_HOST: "app.deza.ai", ADMIN_HOST: "admin.deza.ai", NEXT_PUBLIC_CLIENT_HOST: "login.deza.ai" })).toBeNull();
    expect(check({ ...PROD_OK, APP_URL: "https://app.deza.ai/" })).toBeNull();
    expect(check(STAGING_OK)).toBeNull();
    expect(check({ APP_URL: "http://localhost:3000" })).toBeNull();
    expect(check({ APP_URL: "https://clinic.pirs.io" })).toBeNull();
  });

  it("names APP_URL on the old domain, with what it should be", () => {
    const w = check({ ...PROD_OK, APP_URL: "https://clinic.pirs.io", LEGACY_ROOT_DOMAIN: "pirs.io" });
    expect(w?.level).toBe("error");
    expect(w?.message).toMatch(/^\[hosts\]/);
    expect(w?.message).toContain("APP_URL is https://clinic.pirs.io");
    expect(w?.message).toContain("https://app.deza.ai");
    // The legacy domain need not be configured for this to be caught.
    expect(check({ ...PROD_OK, APP_URL: "https://clinic.pirs.io" })?.message).toContain("APP_URL is https://clinic.pirs.io");
  });

  it("on Preview it is a warning, and only says what is wrong for staging", () => {
    const w = check({ ...STAGING_OK, APP_URL: "https://staging.pirs.io" });
    expect(w?.level).toBe("warn");
    expect(w?.message).toContain("APP_URL is https://staging.pirs.io");
    expect(check({ ...STAGING_OK, CLIENT_APP_URL: "https://login.deza.ai" })?.message).toContain("CLIENT_APP_URL");
  });

  it("names each kind of bad APP_URL", () => {
    expect(check({ ...PROD_OK, APP_URL: undefined })?.message).toContain("APP_URL is not set");
    expect(check({ ...PROD_OK, APP_URL: "" })?.message).toContain("APP_URL is not set");
    expect(check({ ...PROD_OK, APP_URL: "http://app.deza.ai" })?.message).toContain("https://");
    expect(check({ ...PROD_OK, APP_URL: '"https://app.deza.ai"' })?.message).toMatch(/APP_URL has quotes or spaces/);
    expect(check({ ...PROD_OK, APP_URL: " https://app.deza.ai" })?.message).toMatch(/APP_URL has quotes or spaces/);
    expect(check({ ...PROD_OK, APP_URL: "https://app.deza.ai/m" })?.message).toMatch(/APP_URL has a path/);
    expect(check({ ...PROD_OK, APP_URL: "https://login.deza.ai" })?.message).toContain("expected https://app.deza.ai");
    expect(check({ ...PROD_OK, APP_URL: "not a url" })?.message).toContain("APP_URL");
  });

  it("names a bad CLIENT_APP_URL", () => {
    expect(check({ ...PROD_OK, CLIENT_APP_URL: "https://login.pirs.io" })?.message).toContain("CLIENT_APP_URL is https://login.pirs.io");
    expect(check({ ...PROD_OK, CLIENT_APP_URL: "https://login.pirs.io" })?.message).toContain("https://login.deza.ai");
    expect(check({ ...PROD_OK, CLIENT_APP_URL: undefined })?.message).toContain("CLIENT_APP_URL is not set");
  });

  it("names a root domain that is the old one, and host overrides off the root domain or clashing", () => {
    expect(check({ ...PROD_OK, NEXT_PUBLIC_ROOT_DOMAIN: "pirs.io", LEGACY_ROOT_DOMAIN: "pirs.io", APP_URL: "https://app.pirs.io", CLIENT_APP_URL: "https://login.pirs.io" })?.message).toContain(
      "NEXT_PUBLIC_ROOT_DOMAIN is pirs.io",
    );
    expect(check({ ...PROD_OK, CLINIC_HOST: "clinic.pirs.io" })?.message).toContain("CLINIC_HOST is clinic.pirs.io");
    expect(check({ ...PROD_OK, ADMIN_HOST: "admin.pirs.io" })?.message).toContain("ADMIN_HOST is admin.pirs.io");
    expect(check({ ...PROD_OK, NEXT_PUBLIC_CLIENT_HOST: "login.pirs.io" })?.message).toContain("NEXT_PUBLIC_CLIENT_HOST is login.pirs.io");
    expect(check({ ...PROD_OK, ADMIN_HOST: "app.deza.ai" })?.message).toMatch(/ADMIN_HOST.*same host/);
  });

  it("lists every problem at once, and never echoes something that is not a plain address", () => {
    const w = check({ ...PROD_OK, APP_URL: "https://clinic.pirs.io", CLIENT_APP_URL: "https://login.pirs.io" });
    expect(w?.message).toContain("APP_URL");
    expect(w?.message).toContain("CLIENT_APP_URL");
    const odd = check({ ...PROD_OK, APP_URL: "https://user:s3cret@app.deza.ai" });
    expect(odd?.message).toContain("APP_URL");
    expect(odd?.message).not.toContain("s3cret");
  });
});
