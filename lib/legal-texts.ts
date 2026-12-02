import "server-only";
import { cache } from "react";
import { rawDb } from "@/lib/db";
import type { TenantDb } from "@/lib/tenant-db";

/**
 * Terms and privacy texts, all plain text typed into a textarea and rendered
 * as text (never HTML).
 *
 * - The platform's own privacy notice and terms: AgencySettings, edited by a
 *   platform admin at /agency/white-label, shown at /legal/privacy and
 *   /legal/terms and linked from every sign-in page.
 * - Each clinic's own terms, privacy text and cancellation policy:
 *   TenantBranding, edited in App Builder → Settings → General, shown in its
 *   client app's Terms & privacy sheet.
 *
 * Text that is only whitespace counts as no text, so nothing links to an
 * empty page.
 */

export const PLATFORM_LEGAL_DOCS = ["privacy", "terms"] as const;
export type PlatformLegalDoc = (typeof PLATFORM_LEGAL_DOCS)[number];

const text = (value: string | null | undefined): string | null => (value && value.trim() ? value : null);

/** The platform's two texts. Platform data, no tenant: read with the raw client. */
export const getPlatformLegal = cache(async (): Promise<Record<PlatformLegalDoc, string | null>> => {
  const row = await rawDb.agencySettings.findFirst({ select: { privacyContent: true, termsContent: true } });
  return { privacy: text(row?.privacyContent), terms: text(row?.termsContent) };
});

/** The text for /legal/<doc>, or null for an unknown doc or one with no text. */
export async function platformLegalText(doc: string): Promise<string | null> {
  if (!(PLATFORM_LEGAL_DOCS as readonly string[]).includes(doc)) return null;
  return (await getPlatformLegal())[doc as PlatformLegalDoc];
}

export type ClinicLegal = { terms: string | null; privacy: string | null; cancellationPolicy: string | null };

/** A clinic's own texts, through its tenant-scoped client. */
export async function getClinicLegal(db: TenantDb): Promise<ClinicLegal> {
  const row = await db.tenantBranding.findFirst({ where: {}, select: { termsContent: true, privacyContent: true, cancellationPolicy: true } });
  return { terms: text(row?.termsContent), privacy: text(row?.privacyContent), cancellationPolicy: text(row?.cancellationPolicy) };
}
