/**
 * When the client app says no, it says it in the client's language.
 *
 * A client action's `error` is shown as it comes, so the words are chosen on
 * the server, from the client's saved language (User.locale) and
 * messages/*.json (clientApp.errors). Before this, a Dutch client was told
 * "Booking in the app isn't available at this clinic." and every other refusal
 * in English.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { rawDb } from "@/lib/db";
import { getTenantDb } from "@/lib/tenant-db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";

const rbacMocks = vi.hoisted(() => ({
  requireCustomerContext: vi.fn(),
  requireStaffContext: vi.fn(),
  requirePermission: vi.fn(),
  requireRole: vi.fn(),
}));
vi.mock("@/lib/rbac", () => rbacMocks);

const clientApp = await import("@/lib/actions/client-app");
const { clientErrorIn } = await import("@/lib/client-errors");

describe("client action errors in the client's language", () => {
  const stamp = Date.now();
  const slug = `client-errors-${stamp}`;
  let tenantId: string;
  let rewardId: string;
  const ctx: Record<"nl" | "en", unknown> = { nl: null, en: null };

  const as = (locale: "nl" | "en") => rbacMocks.requireCustomerContext.mockResolvedValue(ctx[locale]);

  beforeAll(async () => {
    // In-app bookings are off by default: every booking action refuses.
    tenantId = (await rawDb.tenant.create({ data: { slug, name: "Words Clinic" } })).id;
    const db = getTenantDb(tenantId);
    await rawDb.tenantBranding.create({ data: { tenantId, businessName: "Words Clinic", currency: "EUR" } });
    const programme = await rawDb.loyaltyProgramme.create({ data: { tenantId } });
    rewardId = (await rawDb.loyaltyReward.create({ data: { tenantId, loyaltyProgrammeId: programme.id, name: "10% off", pointsCost: 500, rewardType: "DISCOUNT_PERCENT", discountPercent: 10, active: true } })).id;
    for (const locale of ["nl", "en"] as const) {
      const u = await rawDb.user.create({ data: { tenantId, email: `${locale}-${stamp}@x.com`, passwordHash: "x", role: "CUSTOMER", locale } });
      const p = await rawDb.customerProfile.create({ data: { tenantId, userId: u.id, firstName: "Sam", lastName: "Client" } });
      ctx[locale] = { db, user: { id: u.id, email: u.email, role: "CUSTOMER", tenantId, tenantSlug: slug, staffProfileId: null, customerProfileId: p.id, permissions: [] } };
    }
  });

  afterAll(async () => {
    await deleteTenantCompletely(tenantId);
  });

  it("booking with bookings off", async () => {
    // Well-formed ids that point at nothing: the switch is checked first.
    const id = "c" + "x".repeat(24);
    const input = { serviceId: id, staffProfileId: id, locationId: id, startAtIso: new Date().toISOString() };
    as("nl");
    expect(await clientApp.clientBookAction(slug, input)).toEqual({ error: "Online boeken in de app is bij deze kliniek niet mogelijk." });
    as("en");
    expect(await clientApp.clientBookAction(slug, input)).toEqual({ error: "Booking in the app isn't available at this clinic." });
  });

  it("a reward that costs more points than the client has, with the plural", async () => {
    as("nl");
    expect(await clientApp.clientRedeemRewardAction(slug, rewardId)).toEqual({ error: clientErrorIn("nl", "needMorePoints", { count: 500 }) });
    as("en");
    expect(await clientApp.clientRedeemRewardAction(slug, rewardId)).toEqual({ error: clientErrorIn("en", "needMorePoints", { count: 500 }) });
    expect(clientErrorIn("nl", "needMorePoints", { count: 500 })).not.toEqual(clientErrorIn("en", "needMorePoints", { count: 500 }));
  });

  it("a profile without a first name, and a half-entered birthday", async () => {
    as("nl");
    expect(await clientApp.clientSaveProfileAction(slug, { firstName: "" })).toEqual({ error: "Vul je voornaam in." });
    expect(await clientApp.clientSaveProfileAction(slug, { firstName: "Sam", birthdayDay: 3 })).toEqual({ error: clientErrorIn("nl", "birthdayPartial") });
    as("en");
    expect(await clientApp.clientSaveProfileAction(slug, { firstName: "" })).toEqual({ error: "First name is required." });
  });

  it("deleting the account without typing the confirmation", async () => {
    as("nl");
    expect(await clientApp.clientDeleteAccountAction(slug, "nope")).toEqual({ error: clientErrorIn("nl", "deleteConfirm") });
    as("en");
    expect(await clientApp.clientDeleteAccountAction(slug, "nope")).toEqual({ error: clientErrorIn("en", "deleteConfirm") });
  });
});

describe("no English left in the client's answers", () => {
  it("client actions return messages from messages/*.json, never a literal", () => {
    const src = readFileSync("lib/actions/client-app.ts", "utf8");
    // A literal sentence, or a shared English constant passed through. The
    // pre-sign-in INVALID_REQUEST and the telemetry codes ("invalid",
    // "rate-limited", never shown) are the only plain values left.
    // `abandon(message)` returns { error: message } with a message it was
    // handed already translated.
    const literal = [...src.matchAll(/return \{ error: ("[^"]*"|`[^`]*`|[A-Za-z_.]+)\s*}/g)]
      .map((m) => m[1]!)
      .filter((v) => !["INVALID_REQUEST", '"invalid"', '"rate-limited"', "message"].includes(v));
    expect(literal).toEqual([]);
  });

  it("the push route and the sign-in/sign-up actions too", () => {
    expect(readFileSync("app/api/push/route.ts", "utf8")).not.toMatch(/error: "|title: "|body: "|message: `/);
    const auth = readFileSync("lib/actions/auth.ts", "utf8");
    expect(auth).not.toMatch(/error: "[A-Z]/);
    expect(auth).not.toMatch(/SIGN_UP_REFUSED|is required"|Enter a valid email|at least 8 characters/);
  });
});
