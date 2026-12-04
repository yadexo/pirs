/**
 * Lists the refunds Stripe has made on clinics' payments that have no Refund
 * row here — in practice, refunds made in a clinic's own Stripe Dashboard
 * before refund.created / refund.updated were handled
 * (docs/security/review-2026-12.md, W-2). For each such payment the app
 * offers more to refund than is really left.
 *
 *   npx tsx prisma/unrecorded-refunds.ts
 *   npx tsx prisma/unrecorded-refunds.ts --clinic testclinic2
 *
 * Read-only: it reads our payments and refunds, lists each connected
 * account's refunds at Stripe, and prints the ones we have no row for. It
 * writes nothing, here or at Stripe.
 */
import { pathToFileURL } from "node:url";
import { createStripe } from "../lib/stripe-client";
import { rawDb } from "../lib/db";
import { AdminSetupError, arg, ask, describeDatabase, exitWith } from "./admin-cli";

/** What this needs of a refund at Stripe. */
export interface StripeRefundLike {
  id: string;
  amount: number;
  status: string | null;
  created: number;
  currency: string;
  payment_intent: string | { id: string } | null;
  metadata?: Record<string, string> | null;
}

export interface OurPayment {
  id: string;
  providerPaymentId: string;
  stripeAccountId: string;
  amountCents: number;
  clinic: string;
  orderNumber: string | null;
  refunds: { id: string; providerRefundId: string | null; amountCents: number; status: string }[];
}

export interface Unrecorded {
  clinic: string;
  orderNumber: string | null;
  paymentId: string;
  account: string;
  refundId: string;
  amountCents: number;
  currency: string;
  status: string | null;
  createdAt: Date;
}

const intentOf = (r: StripeRefundLike) => (typeof r.payment_intent === "string" ? r.payment_intent : (r.payment_intent?.id ?? null));

/**
 * The refunds at Stripe that match one of our payments but none of its rows:
 * not by Stripe's id, and not by the row id the app sends as
 * `metadata.refundId`. A refund on an intent we have no payment for is not
 * ours to report.
 */
export function findUnrecorded(payments: OurPayment[], refunds: StripeRefundLike[]): Unrecorded[] {
  const byIntent = new Map(payments.map((p) => [p.providerPaymentId, p]));
  const out: Unrecorded[] = [];
  for (const r of refunds) {
    const pi = intentOf(r);
    const payment = pi ? byIntent.get(pi) : undefined;
    if (!payment) continue;
    const ourRow = r.metadata?.refundId;
    if (payment.refunds.some((row) => row.providerRefundId === r.id || (ourRow && row.id === ourRow))) continue;
    out.push({
      clinic: payment.clinic,
      orderNumber: payment.orderNumber,
      paymentId: payment.id,
      account: payment.stripeAccountId,
      refundId: r.id,
      amountCents: r.amount,
      currency: r.currency,
      status: r.status,
      createdAt: new Date(r.created * 1000),
    });
  }
  return out.sort((a, b) => a.clinic.localeCompare(b.clinic) || a.createdAt.getTime() - b.createdAt.getTime());
}

/** Our card payments, by connected account, optionally for one clinic. */
export async function loadPayments(slug?: string): Promise<OurPayment[]> {
  const rows = await rawDb.payment.findMany({
    where: {
      provider: "STRIPE",
      providerPaymentId: { not: null },
      stripeAccountId: { not: null },
      ...(slug ? { tenant: { slug } } : {}),
    },
    select: {
      id: true,
      providerPaymentId: true,
      stripeAccountId: true,
      amountCents: true,
      tenant: { select: { slug: true } },
      order: { select: { orderNumber: true } },
      refunds: { select: { id: true, providerRefundId: true, amountCents: true, status: true } },
    },
  });
  return rows.map((p) => ({
    id: p.id,
    providerPaymentId: p.providerPaymentId!,
    stripeAccountId: p.stripeAccountId!,
    amountCents: p.amountCents,
    clinic: p.tenant.slug,
    orderNumber: p.order?.orderNumber ?? null,
    refunds: p.refunds,
  }));
}

export type ListRefunds = (stripeAccountId: string) => AsyncIterable<StripeRefundLike>;

/** Every refund at Stripe on the accounts our payments were charged on, matched against our rows. */
export async function collect(listRefunds: ListRefunds, slug?: string): Promise<{ accounts: number; payments: number; unrecorded: Unrecorded[] }> {
  const payments = await loadPayments(slug);
  const accounts = [...new Set(payments.map((p) => p.stripeAccountId))];
  const refunds: StripeRefundLike[] = [];
  for (const account of accounts) {
    for await (const r of listRefunds(account)) refunds.push(r);
  }
  return { accounts: accounts.length, payments: payments.length, unrecorded: findUnrecorded(payments, refunds) };
}

const money = (cents: number, currency: string) => `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;

async function main() {
  const slug = arg("clinic")?.trim().toLowerCase();
  if (!process.env.STRIPE_SECRET_KEY) {
    // Prompted, not typed as an argument: a secret key in shell history is a secret leaked.
    process.env.STRIPE_SECRET_KEY = (await ask("Stripe secret key (input hidden): ", { hidden: true })).trim();
  }
  if (!process.env.STRIPE_SECRET_KEY) throw new AdminSetupError("No Stripe secret key given. Nothing was read.");
  console.log(`Reading ${describeDatabase(process.env.DATABASE_URL)}${slug ? `, clinic ${slug}` : ", every clinic"}`);

  const stripe = createStripe(process.env.STRIPE_SECRET_KEY);
  const { accounts, payments, unrecorded } = await collect(
    (account) => stripe.refunds.list({ limit: 100 }, { stripeAccount: account }) as AsyncIterable<StripeRefundLike>,
    slug,
  );

  console.log(`Checked ${payments} card payment(s) on ${accounts} Stripe account(s).\n`);
  if (unrecorded.length === 0) {
    console.log("Every refund at Stripe has its row here. Nothing to fix.");
    return;
  }
  console.log(`${unrecorded.length} refund(s) at Stripe with no row here:\n`);
  for (const u of unrecorded) {
    console.log(
      `  ${u.clinic.padEnd(16)} order ${(u.orderNumber ?? "(none)").padEnd(14)} ${u.refundId}  ${money(u.amountCents, u.currency).padStart(12)}  ${(u.status ?? "?").padEnd(9)} ${u.createdAt.toISOString().slice(0, 10)}  payment ${u.paymentId}`,
    );
  }
  console.log("\nNothing was changed.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch(exitWith)
    .finally(() => rawDb.$disconnect());
}
