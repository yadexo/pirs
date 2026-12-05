import "server-only";
import { headers } from "next/headers";

/**
 * The caller's address, for rate limiting — inside a server action or route handler.
 *
 * Trusts the first X-Forwarded-For address, which is right on Vercel only:
 * Vercel overwrites the header with the address it saw. Behind any other
 * proxy, or a CDN in front of Vercel, the caller would choose the address
 * the sign-in and IP limits count against, which defeats them
 * (docs/security/review-2026-12.md, S-1). On another host, read the
 * platform's own header (cf-connecting-ip, say) or the right-most address
 * added by a proxy you trust — here and in ipFromRequest
 * (lib/auth-credentials.ts), which must agree.
 */
export async function clientIp(): Promise<string> {
  const h = await headers();
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
}
