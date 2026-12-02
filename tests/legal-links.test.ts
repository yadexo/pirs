/**
 * Where the terms and privacy texts show up. The data itself is tested in
 * tests/integration/legal-texts.test.ts.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { RESERVED_SLUGS, clientAppPath, clinicDomainRoute } from "@/lib/portal-hosts";
import nl from "@/messages/nl.json";
import en from "@/messages/en.json";

const read = (f: string) => readFileSync(f, "utf8");

describe("the client app's Terms & privacy sheet", () => {
  const profile = read("app/app/[merchantSlug]/profile/profile-view.tsx");

  it("shows the clinic's own three texts, as plain text", () => {
    for (const field of ["legal.terms", "legal.privacy", "legal.cancellationPolicy"]) expect(profile).toContain(field);
    expect(profile).toMatch(/className="ca-legal-text"/);
    expect(profile).not.toMatch(/dangerouslySetInnerHTML/);
  });

  it("links the platform's own notice and terms", () => {
    expect(profile).toMatch(/<PlatformLegalLinks /);
  });
});

describe("the platform's links on every sign-in page", () => {
  it("are on the client sign-in, the portal and admin sign-in, forgot password and set password", () => {
    expect(read("app/app/[merchantSlug]/onboarding.tsx")).toMatch(/<PlatformLegalLinks /);
    for (const page of ["app/login/page.tsx", "app/forgot-password/page.tsx", "app/set-password/page.tsx"]) {
      expect(read(page), page).toMatch(/<PlatformLegalLinks /);
    }
  });

  it("link only to texts that exist, so none of them leads to a 404", () => {
    const links = read("components/platform-legal-links.tsx");
    expect(links).toMatch(/legal\.privacy && /);
    expect(links).toMatch(/legal\.terms && /);
  });

  it("are worded in Dutch and English", () => {
    for (const messages of [nl, en]) {
      const l = (messages as unknown as Record<string, Record<string, string>>).legal;
      expect(l).toBeTruthy();
      for (const key of ["privacy", "terms", "privacyTitle", "termsTitle", "clinicTerms", "clinicPrivacy", "clinicCancellation"]) expect(l![key], key).toBeTruthy();
    }
  });
});

describe("the /legal pages on every host", () => {
  it("can never be taken by a clinic slug, and are served as they are", () => {
    expect(RESERVED_SLUGS.has("legal")).toBe(true);
    expect(clientAppPath("/legal/privacy")).toBeNull();
    expect(clinicDomainRoute("/legal/terms")).toEqual({ kind: "as-is" });
  });

  it("show only privacy and terms, as plain text, and 404 without text", () => {
    const page = read("app/legal/[doc]/page.tsx");
    expect(page).toMatch(/notFound\(\)/);
    expect(page).toMatch(/platformLegalText\(/);
    expect(page).not.toMatch(/dangerouslySetInnerHTML/);
  });
});
