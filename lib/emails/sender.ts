/**
 * "Clinic Name <no-reply@our-domain.com>" — the clinic's own name on the
 * From line, sent through our one verified sending address. EMAIL_FROM holds
 * that address (and may already carry its own display name, which this
 * replaces with the clinic's).
 */
export function senderFor(clinicName: string): string | undefined {
  const envFrom = process.env.EMAIL_FROM;
  if (!envFrom) return undefined;
  const m = /<([^>]+)>/.exec(envFrom);
  const address = (m?.[1] ?? envFrom).trim();
  if (!address) return undefined;
  // A clinic name can't carry <, >, ", \ or a line break without breaking
  // the header, and it is quoted, so a comma or semicolon in it stays part
  // of the name: unquoted, "Smith, Jones & Co" could be read as two
  // addresses (docs/security/review-2026-12.md, F-6).
  const safeName = clinicName.replace(/[\r\n]+/g, " ").replace(/["<>\\]/g, "").replace(/\s+/g, " ").trim() || "Notifications";
  return `"${safeName}" <${address}>`;
}
