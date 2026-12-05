/**
 * Every link a clinic owner, staff member or platform admin is emailed opens
 * on the host they belong to, whatever APP_URL says.
 *
 * A new clinic owner's welcome email opened on clinic.pirs.io — the domain the
 * platform moved off — because every staff link was `${APP_URL}/…` and
 * Production's APP_URL still named the old host. The redirect after setting a
 * password was relative, so it stayed there too. A platform admin's links had
 * a second problem: APP_URL is the clinic portal, whose sign-in only ever
 * considers clinic accounts (lib/portal-scope.ts), so an invited admin could
 * not sign in where the email sent them.
 *
 * In real production the hosts now come from lib/portal-hosts.ts: the clinic
 * portal (app.<root>) for clinic accounts, the admin host (admin.<root>) for
 * platform admins. Elsewhere — staging, a developer's machine — APP_URL is
 * still the one host there is.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { rawDb } from "@/lib/db";
import { hashPassword } from "@/lib/password";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";
import { issuePasswordToken } from "@/lib/password-tokens";
import { ADMIN_HOST, PORTAL_HOST } from "@/lib/portal-hosts";
import { ENROLLED } from "../helpers/enrolled";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.211" }),
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));
const authMock = vi.hoisted(() => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("@/auth", () => authMock);
vi.mock("@/client-auth", () => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));
const mail = vi.hoisted(() => ({ sent: [] as { to: string; body: string; html?: string }[] }));
vi.mock("@/lib/providers/notifications", () => ({
  getEmailProvider: () => ({
    send: async (message: { to: string; body: string; html?: string }) => {
      mail.sent.push(message);
      return { providerMessageId: "re_1", status: "SENT" };
    },
  }),
}));

const { createClinicWithOwner } = await import("@/lib/clinic-create");
const { createPlatformAdminInvite } = await import("@/lib/platform-admin-create");
const { inviteStaffAction } = await import("@/lib/actions/clinic-settings");
const { requestPasswordResetAction, setPasswordAction } = await import("@/lib/actions/password");

const STAFF = `https://${PORTAL_HOST}`;
const ADMIN = `https://${ADMIN_HOST}`;

/** Every http(s) link in an email, from its text and its HTML. */
function linksIn(message: { body: string; html?: string } | undefined): string[] {
  const text = `${message?.body ?? ""} ${message?.html ?? ""}`;
  return [...new Set(text.match(/https?:\/\/[^\s"'<>)]+/g) ?? [])].filter((url) => /set-password|\/login/.test(url));
}
const lastTo = (to: string) => [...mail.sent].reverse().find((m) => m.to === to);

/** Where a server action's redirect() was sending the browser (tests/setup.ts mocks redirect to throw this). */
async function redirectOf(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.startsWith("NEXT_REDIRECT:")) return message.slice("NEXT_REDIRECT:".length);
    throw err;
  }
  return null;
}

/** Puts variables back as they were. Assigning undefined to process.env stores the string "undefined". */
function restoreEnv(saved: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe("staff and admin email links", () => {
  const stamp = Date.now();
  const saved = { VERCEL_ENV: process.env.VERCEL_ENV, APP_URL: process.env.APP_URL };
  const tenants: string[] = [];
  const users: string[] = [];
  let clinicId: string;

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    clinicId = (await rawDb.tenant.create({ data: { slug: `sel-${stamp}`, name: "Staff Links Clinic" } })).id;
    tenants.push(clinicId);
    const owner = await rawDb.user.create({ data: { tenantId: clinicId, email: `sel-owner-${stamp}@example.com`, passwordHash: await hashPassword("sel-Password-123!"), role: "TENANT_ADMIN", twoFactor: ENROLLED } });
    users.push(owner.id);
    await rawDb.staffProfile.create({ data: { tenantId: clinicId, userId: owner.id, firstName: "Sel", lastName: "Owner" } });
    authMock.auth.mockResolvedValue({
      user: { id: owner.id, email: owner.email, name: "Sel", role: "TENANT_ADMIN", tenantId: clinicId, tenantSlug: null, staffProfileId: null, customerProfileId: null, permissions: "ALL" },
    });
    users.push((await rawDb.user.create({ data: { email: `sel-admin-${stamp}@example.com`, passwordHash: await hashPassword("sel-Password-123!"), role: "PLATFORM_ADMIN" } })).id);
  });
  afterAll(async () => {
    for (const id of tenants) await deleteTenantCompletely(id).catch(() => undefined);
    await rawDb.user.deleteMany({ where: { email: { contains: `-${stamp}@example.com` } } });
  });

  describe("in production, with APP_URL still on the old domain", () => {
    beforeEach(() => {
      process.env.VERCEL_ENV = "production";
      process.env.APP_URL = "https://clinic.pirs.io";
    });
    afterEach(() => {
      restoreEnv(saved);
    });

    it("a new clinic owner's welcome opens on the clinic portal", async () => {
      const email = `sel-new-owner-${stamp}@example.com`;
      const created = await createClinicWithOwner({ name: `Sel New ${stamp}`, contactEmail: email, currency: "EUR", timezone: "Europe/Amsterdam" });
      tenants.push(created.tenantId);
      const links = linksIn(lastTo(email));
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) expect(link.startsWith(`${STAFF}/`), link).toBe(true);
    });

    it("a staff invite opens on the clinic portal", async () => {
      const fd = new FormData();
      fd.set("firstName", "Stef");
      fd.set("lastName", "Staff");
      fd.set("email", `sel-staff-${stamp}@example.com`);
      const result = await inviteStaffAction(clinicId, fd);
      expect(result).toMatchObject({ ok: true });
      for (const link of [...linksIn(lastTo(`sel-staff-${stamp}@example.com`)), (result as { inviteLink?: string }).inviteLink ?? ""]) {
        expect(link.startsWith(`${STAFF}/set-password?token=`), link).toBe(true);
      }
    });

    it("a platform admin's invite opens on the admin host", async () => {
      const email = `sel-new-admin-${stamp}@example.com`;
      await createPlatformAdminInvite({ email, firstName: "Ada", lastName: "Admin" });
      const links = linksIn(lastTo(email));
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) expect(link.startsWith(`${ADMIN}/`), link).toBe(true);
    });

    const reset = async (email: string, portal: string) => {
      await rawDb.rateLimitBucket.deleteMany({ where: { OR: [{ key: `reset:email:${email}` }, { key: "reset:ip:203.0.113.211" }] } });
      const fd = new FormData();
      fd.set("email", email);
      fd.set("portal", portal);
      await requestPasswordResetAction(undefined, fd);
      return linksIn(lastTo(email));
    };

    it("a clinic account's reset link opens on the clinic portal", async () => {
      const links = await reset(`sel-owner-${stamp}@example.com`, "clinic");
      expect(links.length).toBe(1);
      expect(links[0]!.startsWith(`${STAFF}/set-password?token=`)).toBe(true);
    });

    it("a platform admin's reset link opens on the admin host, from either door that finds them", async () => {
      for (const portal of ["admin", "staff"]) {
        const links = await reset(`sel-admin-${stamp}@example.com`, portal);
        expect(links.length, portal).toBe(1);
        expect(links[0]!.startsWith(`${ADMIN}/set-password?token=`), portal).toBe(true);
      }
    });

    const setPassword = async (userId: string) => {
      await rawDb.rateLimitBucket.deleteMany({ where: { key: "set-password:203.0.113.211" } });
      const fd = new FormData();
      fd.set("token", await issuePasswordToken(userId, 60 * 60 * 1000));
      fd.set("password", "sel-New-Password-123!");
      fd.set("confirm", "sel-New-Password-123!");
      return redirectOf(() => setPasswordAction(undefined, fd));
    };

    it("after setting a password, a clinic account goes to the clinic portal's sign-in, even from an old link", async () => {
      expect(await setPassword(users[0]!)).toBe(`${STAFF}/login?reason=password-updated`);
    });

    it("and a platform admin to the admin host's", async () => {
      expect(await setPassword(users[1]!)).toBe(`${ADMIN}/login?reason=password-updated`);
    });
  });

  describe("outside production", () => {
    beforeEach(() => {
      process.env.VERCEL_ENV = "preview";
      process.env.APP_URL = "https://staging.example.test";
    });
    afterEach(() => {
      restoreEnv(saved);
    });

    it("links use APP_URL, the one host staging has", async () => {
      const email = `sel-stg-admin-${stamp}@example.com`;
      await createPlatformAdminInvite({ email, firstName: "Sam", lastName: "Staging" });
      for (const link of linksIn(lastTo(email))) expect(link.startsWith("https://staging.example.test/"), link).toBe(true);
    });

    it("and the redirect after setting a password stays on the host in use", async () => {
      await rawDb.rateLimitBucket.deleteMany({ where: { key: "set-password:203.0.113.211" } });
      const fd = new FormData();
      fd.set("token", await issuePasswordToken(users[0]!, 60 * 60 * 1000));
      fd.set("password", "sel-Other-Password-123!");
      fd.set("confirm", "sel-Other-Password-123!");
      expect(await redirectOf(() => setPasswordAction(undefined, fd))).toBe("/login?reason=password-updated");
    });
  });
});
