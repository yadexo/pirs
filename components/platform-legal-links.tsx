import Link from "next/link";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";

/**
 * "Privacy · Terms": the platform's own privacy notice and terms
 * (lib/legal-texts.ts), under every sign-in page and in the client app's
 * Terms & privacy sheet.
 *
 * Takes whether each text exists rather than reading it, so it renders the
 * same in a server page and inside a client component. A text nobody has
 * written yet gets no link, so nothing here ever leads to a 404; with
 * neither, it renders nothing at all.
 */
export function PlatformLegalLinks({ legal, className }: { legal: { privacy: boolean; terms: boolean }; className?: string }) {
  const t = useTranslations("legal");
  if (!legal.privacy && !legal.terms) return null;
  return (
    <nav aria-label={t("platformLinksLabel")} className={cn("flex items-center justify-center gap-2 text-[12px] text-current opacity-70", className)}>
      {legal.privacy && (
        <Link href="/legal/privacy" prefetch={false} className="underline underline-offset-2">
          {t("privacy")}
        </Link>
      )}
      {legal.privacy && legal.terms && <span aria-hidden="true">·</span>}
      {legal.terms && (
        <Link href="/legal/terms" prefetch={false} className="underline underline-offset-2">
          {t("terms")}
        </Link>
      )}
    </nav>
  );
}

/** What PlatformLegalLinks needs, from the texts themselves. */
export function legalLinkFlags(legal: { privacy: string | null; terms: string | null }): { privacy: boolean; terms: boolean } {
  return { privacy: legal.privacy !== null, terms: legal.terms !== null };
}
