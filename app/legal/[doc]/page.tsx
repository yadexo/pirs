import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { rawDb } from "@/lib/db";
import { platformLegalText, type PlatformLegalDoc } from "@/lib/legal-texts";

type Params = { params: Promise<{ doc: string }> };

/**
 * The platform's own privacy notice and terms, as the admin typed them at
 * /agency/white-label: plain text, paragraphs kept, nothing interpreted as
 * HTML. A 404 for anything else, or for a text nobody has written yet
 * (nothing links there then; see components/platform-legal-links.tsx).
 *
 * Served on every host this app answers (lib/portal-hosts.ts reserves
 * "legal"), never on the apex marketing site.
 */
export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { doc } = await params;
  const t = await getTranslations("legal");
  if (doc !== "privacy" && doc !== "terms") return {};
  return { title: t(doc === "privacy" ? "privacyTitle" : "termsTitle") };
}

export default async function LegalPage({ params }: Params) {
  const { doc } = await params;
  const text = await platformLegalText(doc);
  if (text === null) notFound();
  const t = await getTranslations("legal");
  const agency = await rawDb.agencySettings.findFirst({ select: { name: true } });
  const title = t((doc as PlatformLegalDoc) === "privacy" ? "privacyTitle" : "termsTitle");

  return (
    <main className="min-h-screen bg-app px-4 py-10">
      <article className="mx-auto max-w-2xl rounded-card border border-border bg-surface p-6 shadow-card sm:p-8">
        <p className="text-[12px] font-medium uppercase tracking-wide text-ink-muted">{agency?.name ?? "Deza"}</p>
        <h1 className="mt-1 text-[22px] font-semibold">{title}</h1>
        <div className="mt-5 whitespace-pre-wrap text-[14px] leading-relaxed">{text}</div>
      </article>
    </main>
  );
}
