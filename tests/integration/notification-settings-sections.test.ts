/**
 * "Send any time" saves round the clock, and stays that way.
 *
 * Two bugs made it impossible to keep 24h sending hours on a clinic:
 *
 * - Ticking "send any time" disables both time selects, and a browser leaves
 *   disabled fields out of the form it submits. The save found no hours and
 *   stored the 09:00-22:00 default. The fields now send 00:00-24:00 in
 *   hidden inputs (app/m/[merchantId]/app-builder/settings/sending-window.tsx).
 * - The notifications page has three forms that all post to
 *   saveNotificationSettingsAction, which wrote every field from whichever
 *   form was saved. Saving the birthday greeting reset the hours; saving the
 *   hours switched the greeting off. Each form now names its section and only
 *   that section is written.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { rawDb } from "@/lib/db";
import { deleteTenantCompletely } from "@/lib/tenant-deletion";
import { isWithinWindow, windowFrom } from "@/lib/marketing-window";
import { ENROLLED } from "../helpers/enrolled";

const authMock = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => authMock);
vi.mock("@/client-auth", () => ({ clientAuth: vi.fn(), clientSignIn: vi.fn(), clientSignOut: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));

const { saveNotificationSettingsAction } = await import("@/lib/actions/clinic-settings");

const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};

describe("the notifications settings forms", () => {
  const stamp = Date.now();
  let clinic: string;
  const settings = () => rawDb.tenantSettings.findUniqueOrThrow({ where: { tenantId: clinic } });

  beforeAll(async () => {
    process.env.AUTH_SECRET ??= "test-secret";
    clinic = (await rawDb.tenant.create({ data: { slug: `sections-${stamp}`, name: "Sections Clinic" } })).id;
    await rawDb.tenantSettings.create({ data: { tenantId: clinic } });
    const ownerId = (await rawDb.user.create({ data: { tenantId: clinic, email: `sections-${stamp}@x.com`, passwordHash: "x", role: "TENANT_ADMIN", twoFactor: ENROLLED } })).id;
    await rawDb.staffProfile.create({ data: { tenantId: clinic, userId: ownerId, firstName: "Sam", lastName: "Owner" } });
    authMock.auth.mockResolvedValue({
      user: { id: ownerId, email: `sections-${stamp}@x.com`, name: "Sam", role: "TENANT_ADMIN", tenantId: clinic, tenantSlug: null, staffProfileId: null, customerProfileId: null, permissions: "ALL" },
    });
  });
  afterAll(async () => {
    await deleteTenantCompletely(clinic);
  });

  it("send the whole day in hidden inputs when 'send any time' is ticked, since the disabled selects are not submitted", () => {
    const fields = readFileSync("app/m/[merchantId]/app-builder/settings/sending-window.tsx", "utf8");
    expect(fields).toMatch(/disabled=\{allDay\}/);
    expect(fields).toMatch(/allDay && \(/);
    expect(fields).toMatch(/<input type="hidden" name="marketingWindowStartMinutes" value=\{0\} \/>/);
    expect(fields).toMatch(/<input type="hidden" name="marketingWindowEndMinutes" value=\{DAY_MINUTES\} \/>/);
  });

  it("each name their own section", () => {
    const page = readFileSync("app/m/[merchantId]/app-builder/settings/sections.tsx", "utf8");
    for (const section of ["sendWhen", "window", "birthday"]) {
      expect(page).toContain(`<input type="hidden" name="section" value="${section}" />`);
    }
  });

  it("store 'send any time' as 00:00-24:00, which is open at three in the morning", async () => {
    // Exactly what the hours form submits with the box ticked.
    expect(await saveNotificationSettingsAction(clinic, form({ section: "window", marketingWindowStartMinutes: "0", marketingWindowEndMinutes: "1440", marketingDailyLimit: "0" }))).toMatchObject({ ok: true });
    const s = await settings();
    expect([s.marketingWindowStartMinutes, s.marketingWindowEndMinutes, s.marketingDailyLimit]).toEqual([0, 1440, 0]);
    const window = windowFrom(s, "Europe/Amsterdam");
    expect(isWithinWindow(new Date("2026-07-01T01:00:00Z"), window)).toBe(true); // 03:00 Amsterdam
    expect(isWithinWindow(new Date("2026-07-01T21:59:00Z"), window)).toBe(true); // 23:59 Amsterdam
  });

  it("keep the hours when the birthday or the 'send when' form is saved", async () => {
    await saveNotificationSettingsAction(clinic, form({ section: "birthday", birthdayMessageEnabled: "on", birthdayMessage: "Happy birthday!", birthdayDiscountPercent: "15", birthdayDiscountDays: "7" }));
    await saveNotificationSettingsAction(clinic, form({ section: "sendWhen", notifyPointsEarned: "on" }));
    const s = await settings();
    expect([s.marketingWindowStartMinutes, s.marketingWindowEndMinutes, s.marketingDailyLimit]).toEqual([0, 1440, 0]);
    expect([s.birthdayMessageEnabled, s.birthdayMessage, s.birthdayDiscountPercent, s.birthdayDiscountDays]).toEqual([true, "Happy birthday!", 15, 7]);
    expect([s.notifyPointsEarned, s.notifyMembershipBilling]).toEqual([true, false]);
  });

  it("keep the birthday greeting and the toggles when the hours are saved", async () => {
    await saveNotificationSettingsAction(clinic, form({ section: "window", marketingWindowStartMinutes: "480", marketingWindowEndMinutes: "1200", marketingDailyLimit: "2" }));
    const s = await settings();
    expect([s.marketingWindowStartMinutes, s.marketingWindowEndMinutes, s.marketingDailyLimit]).toEqual([480, 1200, 2]);
    expect([s.birthdayMessageEnabled, s.birthdayMessage, s.birthdayDiscountPercent]).toEqual([true, "Happy birthday!", 15]);
    expect(s.notifyPointsEarned).toBe(true);
  });

  it("refuse a section that does not exist, and change nothing", async () => {
    expect(await saveNotificationSettingsAction(clinic, form({ section: "everything", marketingWindowStartMinutes: "0", marketingWindowEndMinutes: "1440" }))).toHaveProperty("error");
    expect((await settings()).marketingWindowStartMinutes).toBe(480);
  });
});
