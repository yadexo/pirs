/**
 * Terms and privacy (docs/operations/go-live-checklist.md F-1, F-2, L-3, L-5).
 *
 * The platform's own privacy notice and terms are text an admin types at
 * /agency/white-label (AgencySettings), shown at /legal/privacy and
 * /legal/terms and linked from every sign-in page. A clinic's own terms,
 * privacy text and cancellation policy, typed in App Builder, are what its
 * clients read in the app: each clinic's own, never another's.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { getTenantDb } from "@/lib/tenant-db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";
import { ENROLLED } from "../helpers/enrolled";

const authMock = vi.hoisted(() => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("@/auth", () => authMock);
vi.mock("@/client-auth", () => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined })),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));

const { saveWhiteLabelAction } = await import("@/lib/actions/agency");
const { getPlatformLegal, getClinicLegal, platformLegalText } = await import("@/lib/legal-texts");

describe("the platform's privacy notice and terms", () => {
  const stamp = Date.now();
  let adminId: string;
  let clinicUserId: string;
  let saved: Awaited<ReturnType<typeof rawDb.agencySettings.findFirst>>;

  const signInAs = (id: string, role: "PLATFORM_ADMIN" | "TENANT_ADMIN") =>
    authMock.auth.mockResolvedValue({
      user: { id, email: `${id}@x.com`, name: "Someone", role, tenantId: null, tenantSlug: null, staffProfileId: null, customerProfileId: null, permissions: "ALL" },
    });

  const form = (fields: Record<string, string>) => {
    const fd = new FormData();
    fd.set("name", saved?.name ?? "Deza");
    fd.set("primaryColor", saved?.primaryColor ?? "#2DD4D9");
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    return fd;
  };

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    saved = await rawDb.agencySettings.findFirst();
    adminId = (await rawDb.user.create({ data: { email: `legal-admin-${stamp}@x.com`, passwordHash: "x", role: "PLATFORM_ADMIN", twoFactor: ENROLLED } })).id;
    clinicUserId = (await rawDb.user.create({ data: { email: `legal-staff-${stamp}@x.com`, passwordHash: "x", role: "TENANT_ADMIN" } })).id;
  });

  afterAll(async () => {
    // Put the one settings row back the way it was, or remove the one this made.
    const row = await rawDb.agencySettings.findFirst({ select: { id: true } });
    if (saved) {
      // Only the two texts this file changes are put back.
      await rawDb.agencySettings.update({ where: { id: saved.id }, data: { privacyContent: saved.privacyContent, termsContent: saved.termsContent } });
    } else if (row) {
      await rawDb.agencySettings.delete({ where: { id: row.id } });
    }
    await rawDb.auditLog.deleteMany({ where: { actorUserId: { in: [adminId, clinicUserId] } } });
    await rawDb.user.deleteMany({ where: { id: { in: [adminId, clinicUserId] } } });
  });

  it("an admin can enter both texts, and they are what the public pages show", async () => {
    signInAs(adminId, "PLATFORM_ADMIN");
    const privacy = "We keep your data in the EU.\n\nSecond paragraph.";
    const res = await saveWhiteLabelAction(undefined, form({ privacyContent: privacy, termsContent: "Use it fairly." }));
    expect(res).toEqual({ success: true });
    expect(await getPlatformLegal()).toEqual({ privacy, terms: "Use it fairly." });
    expect(await platformLegalText("privacy")).toBe(privacy);
    expect(await platformLegalText("terms")).toBe("Use it fairly.");
  });

  it("an admin can clear a text again, and a cleared or unknown page has no text", async () => {
    signInAs(adminId, "PLATFORM_ADMIN");
    await saveWhiteLabelAction(undefined, form({ privacyContent: "Still here.", termsContent: "   " }));
    expect(await getPlatformLegal()).toEqual({ privacy: "Still here.", terms: null });
    expect(await platformLegalText("terms")).toBeNull();
    expect(await platformLegalText("cookies")).toBeNull();
  });

  it("refuses a text over 20,000 characters", async () => {
    signInAs(adminId, "PLATFORM_ADMIN");
    const res = await saveWhiteLabelAction(undefined, form({ privacyContent: "x".repeat(20001) }));
    expect(res).toHaveProperty("error");
    expect((await getPlatformLegal()).privacy).toBe("Still here.");
  });

  it("nobody but a platform admin can change them", async () => {
    signInAs(clinicUserId, "TENANT_ADMIN");
    const res = await saveWhiteLabelAction(undefined, form({ privacyContent: "Hijacked." }));
    expect(res).toHaveProperty("error");
    expect((await getPlatformLegal()).privacy).toBe("Still here.");
  });
});

describe("a clinic's own terms, privacy text and cancellation policy", () => {
  const stamp = Date.now();
  const clinics: string[] = [];

  beforeAll(async () => {
    for (const i of ["a", "b"] as const) {
      const id = (await rawDb.tenant.create({ data: { slug: `legal-${i}-${stamp}`, name: `Legal ${i}` } })).id;
      clinics.push(id);
      await rawDb.tenantBranding.create({
        data: { tenantId: id, businessName: `Legal ${i}`, termsContent: `Clinic ${i} terms`, privacyContent: i === "a" ? "A privacy" : null, cancellationPolicy: i === "a" ? "24 hours" : "  " },
      });
    }
  });
  afterAll(async () => {
    for (const id of clinics) await deleteTenantCompletely(id);
  });

  it("are each clinic's own, with nothing typed treated as nothing", async () => {
    expect(await getClinicLegal(getTenantDb(clinics[0]!))).toEqual({ terms: "Clinic a terms", privacy: "A privacy", cancellationPolicy: "24 hours" });
    expect(await getClinicLegal(getTenantDb(clinics[1]!))).toEqual({ terms: "Clinic b terms", privacy: null, cancellationPolicy: null });
  });
});
