"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireCustomerContext } from "@/lib/rbac";
import { rawDb } from "@/lib/db";
import { getAvailableSlots } from "@/lib/availability";
import { bookingProblem, holdSlot, SLOT_TAKEN } from "@/lib/booking-rules";
import { clinicZone } from "@/lib/clinic-zone";
import { inAppBookingsOn } from "@/lib/in-app-bookings";
import { addCalendarMonths, addDays, todayIn } from "@/lib/clinic-time";
import { lockRow, LOCKED_CLAIM } from "@/lib/row-lock";
import type { Prisma } from "@prisma/client";
import type { TenantDb } from "@/lib/tenant-db";
import { adjustLoyaltyPoints, InsufficientPointsError, rewardDiscountCents } from "@/lib/loyalty";
import { getPaymentProvider } from "@/lib/providers/payments";
import { mockDeclineRequested } from "@/lib/providers/payments/mock";
import { writeAuditLog } from "@/lib/audit";
import { nanoid } from "nanoid";
import { tenantCurrency } from "@/lib/currency";
import { recordActivity } from "@/lib/activity";
import { clinicPaymentMode, createDirectCharge } from "@/lib/stripe-payments";
import { completePaidOrder, releaseFailedOrder } from "@/lib/order-completion";
import { createItemsForOrder } from "@/lib/redeemable";
import { createPackagesForOrder } from "@/lib/customer-packages";
import { bookingDepositCents } from "@/lib/booking-deposit";
import { memberCandidatesFor, resolveDiscount } from "@/lib/discounts";
import { MEMBERSHIP_HOLDS_SLOT } from "@/lib/membership-status";
import { adjustAccountCredit, availableCredit, creditToApply, InsufficientCreditError } from "@/lib/account-credit";
import { computeVatCents } from "@/lib/checkout-calculations";
import { canGiveSessions, type TransferRefusal } from "@/lib/package-pricing";
import { notifySessionsReceived } from "@/lib/client-notifications";
import {
  cancelMembershipSubscription,
  createMembershipSubscription,
  ensureStripeCustomer,
  ensureStripePrice,
} from "@/lib/memberships-billing";
import { setLocaleCookie, type AppLocale } from "@/lib/locale-cookie";
import { requestOrigin } from "@/lib/request-origin";
import { recordPromptEvent } from "@/lib/notification-prompt-data";
import { OFFERS_SNOOZE_MS } from "@/lib/offers-prompt";
import { recordInstallEvent } from "@/lib/install-nudge-data";
import { rateLimit } from "@/lib/rate-limit";
import { addableQuantity, chargeableLine, MAX_CART_QUANTITY, settableQuantity } from "@/lib/cart-quantity";
import { arg, args, INVALID_REQUEST, InvalidActionArgsError, validArgs } from "@/lib/action-args";
import { isDeleteConfirmation } from "@/lib/account-closure";
import { accountClosedEmail } from "@/lib/emails/templates";
import { senderFor } from "@/lib/emails/sender";
import { logEmailSend } from "@/lib/emails/send-log";
import { getEmailProvider } from "@/lib/providers/notifications";
import { clientError, clientErrorText, type ClientErrorKey } from "@/lib/client-errors";
import { reportCaught } from "@/lib/observability";

/** Why sessions can not be given, in the client's words. */
const GIVE_REFUSAL: Record<Extract<TransferRefusal, { ok: false }>["reason"], ClientErrorKey> = {
  "not-transferable": "giveNotTransferable",
  expired: "giveExpired",
  "none-left": "giveNoneLeft",
  "too-many": "giveTooMany",
  self: "giveSelf",
};

/**
 * Every mutating action the client app can perform.
 *
 * These write to the same tenant-scoped tables the clinic portal reads, so a
 * booking here shows up in /m/:id/appointments, a purchase in /m/:id/shop,
 * and points on the client's row in /m/:id/clients. Nothing is mocked.
 */

function revalidateClient(slug: string) {
  revalidatePath(`/app/${slug}`, "layout");
}

// ---------------------------------------------------------------------------
// Booking
// ---------------------------------------------------------------------------

export async function getBookingOptionsForServiceAction(serviceId: string) {
  if (!validArgs(args([arg.id]), [serviceId])) throw new InvalidActionArgsError();
  const { db, user } = await requireCustomerContext();
  if (!(await inAppBookingsOn(user.tenantId!))) return clientError(user.id, "bookingsOff");

  const [service, staff, locations] = await Promise.all([
    db.service.findFirst({ where: { id: serviceId, active: true } }),
    db.staffProfile.findMany({
      where: { active: true, services: { some: { serviceId } } },
      select: { id: true, firstName: true, lastName: true },
      orderBy: { firstName: "asc" },
    }),
    db.location.findMany({ where: { active: true }, orderBy: { isPrimary: "desc" }, select: { id: true, name: true } }),
  ]);
  if (!service) return null;

  // The clinic's next seven days, decided here in the clinic's zone: the
  // phone builds no dates, so its own zone and clock cannot shift them.
  const today = todayIn(await clinicZone(db));
  return {
    durationMinutes: service.durationMinutes,
    staff: staff.map((s) => ({ id: s.id, name: `${s.firstName} ${s.lastName}`.trim() })),
    locations,
    days: Array.from({ length: 7 }, (_, i) => addDays(today, i + 1)),
  };
}

/** The free start times on one of the clinic's calendar days ("2026-11-19"). */
export async function getClientSlotsAction(
  staffProfileId: string,
  locationId: string,
  durationMinutes: number,
  day: string,
): Promise<string[] | { error: string }> {
  if (!validArgs(args([arg.id, arg.id, arg.int(5, 600), arg.day]), [staffProfileId, locationId, durationMinutes, day])) throw new InvalidActionArgsError();
  const { db, user } = await requireCustomerContext();
  if (!(await inAppBookingsOn(user.tenantId!))) return clientError(user.id, "bookingsOff");
  const slots = await getAvailableSlots(db, {
    staffProfileId,
    locationId,
    serviceDurationMinutes: durationMinutes,
    day,
    timeZone: await clinicZone(db),
  });
  return slots.map((s) => s.toISOString());
}

/**
 * Strict: every field is a plain id or a date, and nothing else is accepted.
 * An object where an id belongs once rewrote every appointment of a clinic
 * (docs/security/review-2026-11-pass2.md, I-3).
 */
const bookSchema = z
  .object({
    serviceId: arg.id,
    staffProfileId: arg.id,
    locationId: arg.id,
    startAtIso: arg.isoDate,
    appointmentId: arg.id.optional(),
  })
  .strict();

export type BookResult =
  | { error: string }
  | { ok: true; when: string; deposit?: undefined }
  | {
      ok: true;
      when: string;
      /** The clinic asks for a deposit: the appointment stays REQUESTED until it is paid. */
      deposit: { orderNumber: string; amountCents: number; payment: { clientSecret: string; publishableKey: string | null; stripeAccountId: string } };
    };

export async function clientBookAction(
  slug: string,
  input: { serviceId: string; staffProfileId: string; locationId: string; startAtIso: string; appointmentId?: string },
): Promise<BookResult> {
  if (!validArgs(args([arg.slug, bookSchema]), [slug, input])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();
  if (!(await inAppBookingsOn(user.tenantId!))) return clientError(user.id, "bookingsOff");
  const customerProfileId = user.customerProfileId!;

  const service = await db.service.findFirst({ where: { id: input.serviceId, active: true } });
  if (!service) return clientError(user.id, "treatmentUnavailable");

  const startAt = new Date(input.startAtIso);
  const endAt = new Date(startAt.getTime() + service.durationMinutes * 60000);

  // A reschedule moves one of the client's own upcoming appointments, for the
  // treatment it was booked for: changing the time is not a way to swap a
  // paid-for treatment for a dearer one.
  const existing = input.appointmentId
    ? await db.appointment.findFirst({
        where: { id: input.appointmentId, customerProfileId, status: { in: ["REQUESTED", "CONFIRMED"] } },
        select: { id: true, serviceId: true },
      })
    : null;
  if (input.appointmentId && !existing) return clientError(user.id, "appointmentNotFound");
  if (existing && existing.serviceId !== service.id) return clientError(user.id, "appointmentNotFound");

  // The same rules for a new booking and a moved one, checked at commit time.
  const problem = await bookingProblem(db, {
    serviceId: service.id,
    durationMinutes: service.durationMinutes,
    staffProfileId: input.staffProfileId,
    locationId: input.locationId,
    startAt,
    excludeAppointmentId: existing?.id,
  });
  if (problem) return clientError(user.id, problem === SLOT_TAKEN ? "slotTaken" : "chooseAgain");

  if (existing) {
    // Scoped by the row found and its owner, never by what was sent. The
    // status is left as it was: moving a requested appointment does not
    // confirm it, and a deposit that was never paid stays unpaid.
    const moved = await holdSlot({ tenantId: user.tenantId!, staffProfileId: input.staffProfileId, startAt, endAt, excludeAppointmentId: existing.id }, (tx) =>
      tx.appointment.updateMany({
        where: { id: existing.id, customerProfileId, tenantId: user.tenantId! },
        data: { startAt, endAt, staffProfileId: input.staffProfileId, locationId: input.locationId },
      }),
    );
    if (!moved) return clientError(user.id, "slotTaken");
  } else {
    const settings = await db.tenantSettings.findFirst({ where: {} });
    const depositCents = bookingDepositCents(settings, service.priceCents);
    const payment = depositCents > 0 ? await clinicPaymentMode(user.tenantId!) : null;

    // A clinic that asks for a deposit but can't take cards yet would otherwise
    // block booking entirely; let the booking through and collect at the desk.
    if (depositCents > 0 && payment && payment.mode === "stripe") {
      const currency = await tenantCurrency(db);
      const orderNumber = `BKG-${Date.now().toString(36).toUpperCase()}-${nanoid(4).toUpperCase()}`;
      // The order and the appointment are made together, only if the slot is still free.
      const held = await holdSlot({ tenantId: user.tenantId!, staffProfileId: input.staffProfileId, startAt, endAt }, async (tx) => {
        const order = await tx.order.create({
          data: {
            tenantId: user.tenantId!,
            customerProfileId: user.customerProfileId!,
            orderNumber,
            currency,
            status: "PENDING",
            subtotalCents: depositCents,
            totalCents: depositCents,
            items: {
              create: [
                {
                  itemType: "SERVICE",
                  serviceId: service.id,
                  name: `Deposit — ${service.name}`,
                  quantity: 1,
                  unitPriceCents: depositCents,
                  totalCents: depositCents,
                  taxCents: 0,
                },
              ],
            },
          } as never,
        });
        const appointment = await tx.appointment.create({
          data: {
            tenantId: user.tenantId!,
            customerProfileId: user.customerProfileId!,
            serviceId: input.serviceId,
            staffProfileId: input.staffProfileId,
            locationId: input.locationId,
            orderId: order.id,
            startAt,
            endAt,
            status: "REQUESTED",
          } as never,
        });
        return { order, appointment };
      });
      if (!held) return clientError(user.id, "slotTaken");
      const { order, appointment } = held;
      try {
        const charge = await createDirectCharge({
          stripeAccountId: payment.stripeAccountId,
          amountCents: depositCents,
          subtotalCents: depositCents,
          currency,
          description: `Deposit for ${service.name}`,
          metadata: { orderId: order.id, orderNumber, tenantId: user.tenantId!, appointmentId: appointment.id },
          idempotencyKey: `booking-${order.id}`,
        });
        await db.payment.create({
          data: {
            orderId: order.id,
            provider: "STRIPE",
            providerPaymentId: charge.paymentIntentId,
            stripeAccountId: charge.stripeAccountId,
            amountCents: depositCents,
            applicationFeeCents: charge.applicationFeeCents,
            currency,
            status: "REQUIRES_ACTION",
          } as never,
        });
        revalidateClient(slug);
        return {
          ok: true,
          when: startAt.toISOString(),
          deposit: {
            orderNumber,
            amountCents: depositCents,
            payment: { clientSecret: charge.clientSecret, publishableKey: charge.publishableKey, stripeAccountId: charge.stripeAccountId },
          },
        };
      } catch (err) {
        await reportCaught(err, "checkout:deposit", { order: order.id });
        await releaseFailedOrder(db, order.id, "the deposit could not be started");
        return clientError(user.id, "depositStartFailed");
      }
    }

    const booked = await holdSlot({ tenantId: user.tenantId!, staffProfileId: input.staffProfileId, startAt, endAt }, (tx) =>
      tx.appointment.create({
        data: {
          tenantId: user.tenantId!,
          customerProfileId: user.customerProfileId!,
          serviceId: input.serviceId,
          staffProfileId: input.staffProfileId,
          locationId: input.locationId,
          startAt,
          endAt,
          status: "REQUESTED",
        } as never,
      }),
    );
    if (!booked) return clientError(user.id, "slotTaken");
  }

  await recordActivity(db, {
    type: "BOOKING",
    customerProfileId: user.customerProfileId,
    summary: `${input.appointmentId ? "Rescheduled" : "Booked"} ${service.name}`,
  });
  revalidateClient(slug);
  return { ok: true, when: startAt.toISOString() };
}

export async function clientCancelAppointmentAction(slug: string, appointmentId: string): Promise<{ error: string } | { ok: true }> {
  if (!validArgs(args([arg.slug, arg.id]), [slug, appointmentId])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();
  if (!(await inAppBookingsOn(user.tenantId!))) return clientError(user.id, "bookingsOff");

  const appt = await db.appointment.findFirst({
    where: { id: appointmentId, customerProfileId: user.customerProfileId! },
  });
  if (!appt) return clientError(user.id, "appointmentNotFound");

  const settings = await db.tenantSettings.findFirst({ where: {} });
  const noticeHours = settings?.appointmentCancellationHours ?? 24;
  const hoursUntil = (appt.startAt.getTime() - Date.now()) / 3_600_000;
  if (hoursUntil < noticeHours) return clientError(user.id, "cancelNotice", { hours: noticeHours });

  await db.appointment.updateMany({
    where: { id: appt.id, customerProfileId: user.customerProfileId! },
    data: { status: "CANCELLED", cancelledAt: new Date(), cancelledBy: "CUSTOMER" },
  });

  await recordActivity(db, { type: "BOOKING_CANCELLED", customerProfileId: user.customerProfileId, summary: "Cancelled an appointment" });
  revalidateClient(slug);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Cart & checkout
// ---------------------------------------------------------------------------

/**
 * One answer for every malformed request. The app never sends one, so whoever
 * gets this is not using the app and is owed no hint about which part was wrong.
 */

export async function clientAddToCartAction(
  slug: string,
  kind: "product" | "service" | "package",
  id: string,
  qty: number,
): Promise<{ error: string } | { ok: true }> {
  if (!validArgs(args([arg.slug, z.enum(["product", "service", "package"]), arg.id, z.number()]), [slug, kind, id, qty])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();

  // The signature above is a wish. What arrives is whatever the browser sent,
  // so every argument is checked before it is used — a quantity of minus one
  // used to subtract its price from the rest of the basket (lib/cart-quantity.ts).
  const quantity = addableQuantity(qty);
  if (quantity === null) return clientError(user.id, "cartRefused");
  qty = quantity;

  const basket =
    (await db.basket.findFirst({ where: { customerProfileId: user.customerProfileId!, status: "OPEN" } })) ??
    (await db.basket.create({ data: { customerProfileId: user.customerProfileId!, status: "OPEN" } as never }));

  if (kind === "package") {
    // A session package: one price for a fixed number of sessions. The sessions
    // themselves are created when the order is paid, not here.
    const pkg = await db.package.findFirst({ where: { id, active: true, archivedAt: null } });
    if (!pkg) return clientError(user.id, "packageUnavailable");
    const line = await db.basketItem.findFirst({ where: { basketId: basket.id, packageId: id } });
    if (line && line.quantity + qty > MAX_CART_QUANTITY) return clientError(user.id, "cartFull", { max: MAX_CART_QUANTITY });
    if (line) await db.basketItem.updateMany({ where: { id: line.id }, data: { quantity: { increment: qty } } });
    else
      await db.basketItem.create({
        data: { basketId: basket.id, itemType: "PACKAGE", packageId: id, quantity: qty, unitPriceCents: pkg.priceCents },
      });
  } else if (kind === "product") {
    const product = await db.product.findFirst({ where: { id, active: true } });
    if (!product) return clientError(user.id, "productNotFound");
    if (product.inventoryQuantity < qty) return clientError(user.id, "notEnoughStock");
    const line = await db.basketItem.findFirst({ where: { basketId: basket.id, productId: id } });
    if (line && line.quantity + qty > MAX_CART_QUANTITY) return clientError(user.id, "cartFull", { max: MAX_CART_QUANTITY });
    if (line) await db.basketItem.updateMany({ where: { id: line.id }, data: { quantity: { increment: qty } } });
    else
      await db.basketItem.create({
        data: { basketId: basket.id, itemType: "PRODUCT", productId: id, quantity: qty, unitPriceCents: product.priceCents },
      });
  } else {
    const service = await db.service.findFirst({ where: { id, active: true } });
    if (!service) return clientError(user.id, "treatmentNotFound");
    const line = await db.basketItem.findFirst({ where: { basketId: basket.id, serviceId: id } });
    if (line && line.quantity + qty > MAX_CART_QUANTITY) return clientError(user.id, "cartFull", { max: MAX_CART_QUANTITY });
    if (line) await db.basketItem.updateMany({ where: { id: line.id }, data: { quantity: { increment: qty } } });
    else
      await db.basketItem.create({
        data: { basketId: basket.id, itemType: "SERVICE", serviceId: id, quantity: qty, unitPriceCents: service.priceCents },
      });
  }

  revalidateClient(slug);
  return { ok: true as const };
}

export async function clientCartAction() {
  const { db, user } = await requireCustomerContext();
  const basket = await db.basket.findFirst({
    where: { customerProfileId: user.customerProfileId!, status: "OPEN" },
    include: { items: { include: { service: true, product: true, package: true } } },
  });

  const items = (basket?.items ?? []).map((i) => ({
    id: i.id,
    name: i.service?.name ?? i.product?.name ?? i.package?.name ?? "Item",
    imageUrl:
      i.service?.imageUrl ??
      i.package?.imageUrl ??
      (Array.isArray(i.product?.images) ? ((i.product!.images as string[])[0] ?? null) : null),
    quantity: i.quantity,
    unitPriceCents: i.unitPriceCents,
  }));

  return { count: items.reduce((s, i) => s + i.quantity, 0), items };
}

export async function clientSetCartQtyAction(
  slug: string,
  itemId: string,
  qty: number,
): Promise<{ error: string } | { ok: true }> {
  if (!validArgs(args([arg.slug, arg.id, z.number()]), [slug, itemId, qty])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();
  const quantity = settableQuantity(qty);
  if (quantity === null) return clientError(user.id, "cartRefused");
  qty = quantity;
  const line = await db.basketItem.findFirst({
    where: { id: itemId, basket: { customerProfileId: user.customerProfileId!, status: "OPEN" } },
  });
  // The cart may have been checked out in another tab since this sheet rendered.
  if (!line) return clientError(user.id, "lineGone");
  // Scoped by the line found and the client's own open basket, never by the id sent.
  const mine = { id: line.id, basket: { customerProfileId: user.customerProfileId!, status: "OPEN" as const } };
  if (qty === 0) await db.basketItem.deleteMany({ where: mine });
  else await db.basketItem.updateMany({ where: mine, data: { quantity: qty } });
  revalidateClient(slug);
  return { ok: true };
}

/**
 * What the cart needs to show besides the items: the client's spendable
 * credit, and what their membership is worth on this basket.
 *
 * Both are read here rather than worked out in the browser, so the cart shows
 * the same numbers the till will charge.
 */
export async function clientCartExtrasAction(): Promise<{
  creditCents: number;
  /** What the basket is actually being discounted by, and by how much. */
  discount: { title: string; source: "PROMOTION" | "MEMBERSHIP"; planName?: string; discountCents: number } | null;
  /**
   * The client has a plan whose discounts cover nothing in this basket — a
   * treatment rate with only products in the cart, or the other way round.
   * Said plainly, because a member being charged full price is exactly the
   * moment to explain why rather than advertise a price they won't get.
   */
  memberDiscountNotApplicable: "services" | "products" | "none" | null;
}> {
  const { db, user } = await requireCustomerContext();

  const basket = await db.basket.findFirst({
    where: { customerProfileId: user.customerProfileId!, status: "OPEN" },
    include: { items: { include: { service: true, product: true, package: true } } },
  });
  // Session packages are left out: a package is already a bundled price, and
  // the saving it advertises is a comparison with single sessions, not a
  // discount. Taking a member rate off it as well would discount it twice.
  const lines = (basket?.items ?? []).filter((i) => i.itemType !== "PACKAGE").map((i) => ({
    kind: (i.itemType === "PRODUCT" ? "PRODUCT" : "SERVICE") as "PRODUCT" | "SERVICE",
    id: (i.itemType === "PRODUCT" ? i.productId : i.serviceId) ?? i.id,
    categoryId: (i.itemType === "PRODUCT" ? i.product?.categoryId : i.service?.categoryId) ?? null,
    unitPriceCents: i.unitPriceCents,
    quantity: i.quantity,
  }));

  // The same resolver checkout uses, on the same basket — so the cart cannot
  // promise a discount the till won't give, which is the whole point of
  // keeping one calculation.
  const [creditCents, applied, member] = await Promise.all([
    availableCredit(db, user.customerProfileId!),
    resolveDiscount({ tenantId: user.tenantId!, customerProfileId: user.customerProfileId!, lines }),
    memberCandidatesFor(user.tenantId!, user.customerProfileId!),
  ]);

  const hasPlan = member.length > 0;
  const planCoversNothingHere = hasPlan && applied?.source !== "MEMBERSHIP" && !member.some((c) => lines.some((l) => c.appliesToKind === l.kind));

  return {
    creditCents,
    discount: applied ? { title: applied.title, source: applied.source, planName: applied.planName, discountCents: applied.discountCents } : null,
    memberDiscountNotApplicable: planCoversNothingHere
      ? member.every((c) => c.appliesToKind === "SERVICE")
        ? "services"
        : member.every((c) => c.appliesToKind === "PRODUCT")
          ? "products"
          : "none"
      : null,
  };
}

/** Rewards the client can afford that reduce an order total. */
export async function clientRedeemableRewardsAction() {
  const { db, user } = await requireCustomerContext();
  const profile = await db.customerProfile.findFirst({ where: { id: user.customerProfileId! } });
  const balance = profile?.loyaltyPointsBalance ?? 0;

  const rewards = await db.loyaltyReward.findMany({
    where: { active: true, rewardType: { in: ["DISCOUNT_AMOUNT", "DISCOUNT_PERCENT"] } },
    orderBy: { pointsCost: "asc" },
  });

  return rewards
    .filter((r) => r.pointsCost <= balance)
    .map((r) => ({
      id: r.id,
      name: r.name,
      pointsCost: r.pointsCost,
      discountAmountCents: r.discountAmountCents,
      discountPercent: r.discountPercent,
    }));
}

/** What the cart does next: nothing more, or collect card details. */
export type CheckoutResult =
  | { error: string }
  | { ok: true; paid: true; orderNumber: string; pointsEarned: number; totalCents: number }
  | {
      ok: true;
      paid: false;
      orderNumber: string;
      totalCents: number;
      /** For the Payment Element; the charge lives on the clinic's own account. */
      payment: { clientSecret: string; publishableKey: string | null; stripeAccountId: string };
    };

/**
 * `useCredit` is a yes/no, never a number: how much of a client's credit a
 * bill can take is read from their balance on the server. A browser that
 * asks for "€500 of credit" gets whatever they actually have, up to the bill.
 */
/**
 * Locks a limited promotion's row and says whether this client may still use
 * it. The caller records the use (a PromotionRedemption) in the same
 * transaction, before the lock is released.
 *
 * Under the lock, simultaneous checkouts count each other's uses: the
 * per-client and overall limits are checked against every use already taken,
 * paid or still pending.
 *
 * Must run before the order is inserted. The order's foreign key to the
 * promotion takes a share lock on this row, and two checkouts that each hold
 * that and then ask for this lock deadlock on each other.
 */
async function promotionUseLeft(tx: Prisma.TransactionClient, tenantId: string, promotionId: string, customerProfileId: string): Promise<boolean> {
  if (!(await lockRow(tx, "Promotion", promotionId, tenantId))) return false;
  const promotion = await tx.promotion.findFirst({ where: { id: promotionId, tenantId }, select: { perCustomerLimit: true, usageLimit: true } });
  if (!promotion) return false;
  const [mine, all] = await Promise.all([
    promotion.perCustomerLimit != null ? tx.promotionRedemption.count({ where: { tenantId, promotionId, customerProfileId } }) : 0,
    promotion.usageLimit != null ? tx.promotionRedemption.count({ where: { tenantId, promotionId } }) : 0,
  ]);
  if (promotion.perCustomerLimit != null && mine >= promotion.perCustomerLimit) return false;
  if (promotion.usageLimit != null && all >= promotion.usageLimit) return false;
  return true;
}

/**
 * A reservation the checkout could not make. Thrown inside the transaction so
 * everything already taken rolls back with it, and turned into the client's
 * message afterwards (the wording needs reads that do not belong inside it).
 */
class CheckoutRefused extends Error {
  constructor(
    readonly key: ClientErrorKey,
    readonly params?: Record<string, string>,
  ) {
    super(`checkout refused: ${key}`);
    this.name = "CheckoutRefused";
  }
}

export async function clientCheckoutAction(
  slug: string,
  rewardId: string | null,
  options: { useCredit?: boolean } = {},
): Promise<CheckoutResult> {
  if (!validArgs(args([arg.slug, arg.id.nullable(), z.object({ useCredit: z.boolean().optional() }).strict()]), [slug, rewardId, options])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();

  const basket = await db.basket.findFirst({
    where: { customerProfileId: user.customerProfileId!, status: "OPEN" },
    include: { items: { include: { service: true, product: true, package: true } } },
  });
  const items = basket?.items ?? [];
  if (!basket || items.length === 0) return clientError(user.id, "cartEmpty");

  // Checked on what is stored, not on what was asked for, and before anything
  // is written: a line with a quantity or a price below zero takes money off
  // every other line, and the total below is floored at nothing — which is
  // how an order came to complete for free. The checks on the way into the
  // cart and the database constraint both stand in front of this; it is here
  // because being wrong about that would cost a clinic real money.
  if (!items.every(chargeableLine)) {
    await reportCaught("Refused a basket with a line the till cannot charge", "checkout:invalid-basket", { basket: basket.id });
    return clientError(user.id, "cartInvalid");
  }

  for (const i of items) {
    if (i.itemType === "PRODUCT" && i.product && i.product.inventoryQuantity < i.quantity) {
      return clientError(user.id, "outOfStock", { name: i.product.name });
    }
  }

  const subtotalCents = items.reduce((s, i) => s + i.unitPriceCents * i.quantity, 0);

  let loyaltyDiscountCents = 0;
  let pointsRedeemed = 0;
  if (rewardId) {
    const reward = await db.loyaltyReward.findFirst({ where: { id: rewardId, active: true } });
    const profile = await db.customerProfile.findFirst({ where: { id: user.customerProfileId! } });
    if (!reward) return clientError(user.id, "rewardUnavailable");
    if ((profile?.loyaltyPointsBalance ?? 0) < reward.pointsCost) return clientError(user.id, "notEnoughPoints");
    pointsRedeemed = reward.pointsCost;
    loyaltyDiscountCents = rewardDiscountCents(reward, subtotalCents);
  }

  // The discount is decided here, from the database, and never taken from
  // anything the browser sent. The shop shows a price; this is what the client
  // is actually charged, and what the PaymentIntent below is built from.
  const applied = await resolveDiscount({
    tenantId: user.tenantId!,
    customerProfileId: user.customerProfileId!,
    // Packages are excluded here for the same reason as in the cart preview:
    // their price is already the bundle, and discounting it again would make
    // the saving they advertise untrue.
    lines: items.filter((i) => i.itemType !== "PACKAGE").map((i) => ({
      kind: i.itemType === "PRODUCT" ? "PRODUCT" : "SERVICE",
      id: (i.itemType === "PRODUCT" ? i.productId : i.serviceId) ?? i.id,
      categoryId: (i.itemType === "PRODUCT" ? i.product?.categoryId : i.service?.categoryId) ?? null,
      unitPriceCents: i.unitPriceCents,
      quantity: i.quantity,
    })),
  });
  const discountCents = applied?.discountCents ?? 0;

  const settings = await db.tenantSettings.findFirst({ where: {} });
  // Prices include VAT, so nothing is added here. The bill is what the clinic
  // asked for the items, less whatever came off; the VAT is a share of that,
  // worked out for the receipt and added to no total.
  const billCents = Math.max(subtotalCents - discountCents - loyaltyDiscountCents, 0);
  const taxCents = computeVatCents(billCents, 0, settings?.vatRateBasisPoints ?? 0);

  // Credit is money the clinic already holds for this client, so it comes off
  // the bill rather than acting as a discount: the VAT was on what they
  // bought, however they pay for it.
  const creditAppliedCents = creditToApply({
    requestedUse: options.useCredit === true,
    availableCents: await availableCredit(db, user.customerProfileId!),
    totalCents: billCents,
  });
  const totalCents = Math.max(billCents - creditAppliedCents, 0);

  const orderNumber = `ORD-${Date.now().toString(36).toUpperCase()}-${nanoid(4).toUpperCase()}`;

  const currency = await tenantCurrency(db);
  // Decided before anything is written: a clinic that can't take card payments
  // must not end up with a pending order and reserved stock. Credit covering
  // the whole bill needs no card, so that case is not blocked.
  const payment = await clinicPaymentMode(user.tenantId!);
  if (payment.mode === "blocked" && totalCents > 0) return clientError(user.id, "paymentsBlocked");
  const provider = getPaymentProvider();

  const tenantId = user.tenantId!;
  const customerProfileId = user.customerProfileId!;

  /**
   * The order and everything it holds, made together or not at all: the
   * offer's use, the stock, the points and the credit. Each reservation is
   * still a conditional write, so two checkouts cannot take the last item or
   * spend the same credit — and if any of them is refused, or anything
   * fails, the whole order rolls back with nothing left to undo. It used to
   * make the order first and take each reservation separately, undoing them
   * with a release of its own; a failure inside that release left the order
   * PENDING with some reservations given back, and the hourly cleanup then
   * gave all of them back again (docs/security/review-2026-12.md, M-2).
   *
   * Locks are taken in the order the release takes them — products, then the
   * client's own row — so a checkout and a release cannot deadlock.
   */
  let order: { id: string };
  try {
    order = await rawDb.$transaction(async (tx) => {
      // A limited offer is taken when the order is made, not when it is paid:
      // counted at payment, five simultaneous checkouts all used a once-only
      // discount (docs/security/review-2026-11-pass2.md, P-6). Checked before
      // the order exists (see promotionUseLeft); a failed order gives the use
      // back (releaseFailedOrder).
      const promotionId = applied?.promotionId && discountCents > 0 ? applied.promotionId : null;
      if (promotionId && !(await promotionUseLeft(tx, tenantId, promotionId, customerProfileId))) throw new CheckoutRefused("offerTaken");

      const placed = await tx.order.create({
        data: {
          tenantId,
          customerProfileId,
          orderNumber,
          currency,
          status: "PENDING",
          subtotalCents,
          discountCents,
          promotionId: applied?.promotionId ?? null,
          loyaltyDiscountCents,
          loyaltyPointsRedeemed: pointsRedeemed,
          taxCents,
          creditAppliedCents,
          totalCents,
          items: {
            create: items.map((i) => ({
              itemType: i.itemType,
              serviceId: i.serviceId,
              productId: i.productId,
              // Without this the sessions a package was bought for would have
              // nothing to point at when the order is paid.
              packageId: i.packageId,
              name: i.service?.name ?? i.product?.name ?? i.package?.name ?? "Item",
              quantity: i.quantity,
              unitPriceCents: i.unitPriceCents,
              totalCents: i.unitPriceCents * i.quantity,
              taxCents: 0,
            })),
          },
        },
        select: { id: true },
      });

      if (promotionId) {
        await tx.promotionRedemption.create({ data: { tenantId, promotionId, customerProfileId, orderId: placed.id, discountAppliedCents: discountCents } });
      }

      // Same order as the release: product rows by id, then the client's row.
      const productLines = items
        .filter((i): i is typeof i & { productId: string } => i.itemType === "PRODUCT" && !!i.productId)
        .sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
      for (const i of productLines) {
        const taken = await tx.product.updateMany({
          where: { id: i.productId, tenantId, inventoryQuantity: { gte: i.quantity } },
          data: { inventoryQuantity: { decrement: i.quantity } },
        });
        if (taken.count === 0) throw i.product?.name ? new CheckoutRefused("soldOutJustNow", { name: i.product.name }) : new CheckoutRefused("itemSoldOut");
      }

      if (pointsRedeemed > 0) {
        try {
          await adjustLoyaltyPoints(
            db,
            {
              customerProfileId,
              points: -pointsRedeemed,
              type: "REDEEMED",
              reason: `Redeemed on order ${orderNumber}`,
              relatedOrderId: placed.id,
              relatedRewardId: rewardId ?? undefined,
            },
            { tx, tenantId },
          );
        } catch (err) {
          if (err instanceof InsufficientPointsError) throw new CheckoutRefused("notEnoughPoints");
          throw err;
        }
      }
      if (creditAppliedCents > 0) {
        try {
          await adjustAccountCredit(
            db,
            { customerProfileId, amountCents: -creditAppliedCents, type: "REDEEMED", reason: `Applied to order ${orderNumber}`, relatedOrderId: placed.id },
            { tx, tenantId },
          );
        } catch (err) {
          // Another checkout spent it first. Nothing is charged and nothing is
          // kept; the client can try again with what they have left.
          if (err instanceof InsufficientCreditError) throw new CheckoutRefused("creditChanged");
          throw err;
        }
      }

      // Paid for entirely out of credit: there is nothing to ask a card for,
      // and the money was collected when the credit was granted. A payment
      // row records what settled it, so the order is not a sale with no
      // payment behind it. Written with the order, so an order whose
      // completion fails below still says how it was paid, and the cleanup
      // that releases it cancels this row with it.
      if (totalCents === 0) {
        await tx.payment.create({
          data: {
            tenantId,
            orderId: placed.id,
            provider: "ACCOUNT_CREDIT",
            // What settled it, not what a card was charged: refunding this
            // gives the credit back rather than touching a bank.
            amountCents: creditAppliedCents,
            currency,
            status: "SUCCEEDED",
          },
        });
      }
      return placed;
    }, LOCKED_CLAIM);
  } catch (err) {
    if (err instanceof CheckoutRefused) return { error: await clientErrorText(user.id, err.key, err.params) };
    throw err;
  }

  /**
   * After the order is committed there is one way to undo it:
   * releaseFailedOrder, the same one the webhook, the cleanup and the client
   * abandoning use. Its PENDING→FAILED claim decides which of them gives
   * everything back, once.
   */
  const fail = async (message: string) => {
    await releaseFailedOrder(db, order.id, "the payment could not be completed");
    return { error: message };
  };

  if (totalCents === 0) {
    const { pointsEarned } = await completePaidOrder(db, order.id);
    await createItemsForOrder(order.id);
    await createPackagesForOrder(order.id);
    revalidateClient(slug);
    return { ok: true, paid: true, orderNumber, pointsEarned, totalCents: 0 };
  }

  // Real cards: the charge is made on the clinic's own Stripe account, the
  // client confirms it in the browser, and the webhook settles the order. The
  // order id is the idempotency key, so a double-submit reuses the same charge.
  if (payment.mode === "stripe") {
    try {
      const charge = await createDirectCharge({
        stripeAccountId: payment.stripeAccountId,
        amountCents: totalCents,
        // The fee follows the money: a discounted basket earns the platform
        // its percentage of what the client actually paid, not of the list
        // price the clinic gave away.
        subtotalCents: Math.max(0, subtotalCents - discountCents),
        currency,
        description: `Order ${orderNumber}`,
        metadata: { orderId: order.id, orderNumber, tenantId, customerProfileId },
        idempotencyKey: `order-${order.id}`,
      });
      await db.payment.create({
        data: {
          orderId: order.id,
          provider: "STRIPE",
          providerPaymentId: charge.paymentIntentId,
          stripeAccountId: charge.stripeAccountId,
          amountCents: totalCents,
          applicationFeeCents: charge.applicationFeeCents,
          currency,
          status: "REQUIRES_ACTION",
        } as never,
      });
      revalidateClient(slug);
      return {
        ok: true,
        paid: false,
        orderNumber,
        totalCents,
        payment: { clientSecret: charge.clientSecret, publishableKey: charge.publishableKey, stripeAccountId: charge.stripeAccountId },
      };
    } catch (err) {
      await reportCaught(err, "checkout:payment", { order: order.id });
      return fail(await clientErrorText(user.id, "paymentStartFailed"));
    }
  }

  // No Stripe keys on this deployment: the mock provider settles immediately.
  const intent = await provider.createIntent({
    amountCents: totalCents,
    currency,
    customerRef: customerProfileId,
    description: `Order ${orderNumber}`,
    // An environment setting, never an argument the caller chose: this action
    // is a live endpoint, and "fail this payment" is not the client's to say.
    simulateFailure: mockDeclineRequested(),
  });

  await db.payment.create({
    data: {
      orderId: order.id,
      provider: provider.name,
      providerPaymentId: intent.providerPaymentId,
      amountCents: totalCents,
      currency,
      status: intent.status,
      failureReason: intent.failureReason,
    } as never,
  });

  if (intent.status !== "SUCCEEDED") {
    // Basket intentionally stays OPEN so the client can retry.
    return fail(intent.failureReason ?? (await clientErrorText(user.id, "paymentFailed")));
  }

  const { pointsEarned } = await completePaidOrder(db, order.id);
  revalidateClient(slug);
  return { ok: true, paid: true, orderNumber, pointsEarned, totalCents };
}

/**
 * Called when the client comes back from the Payment Element. The webhook is
 * what actually settles the order; this only reports where it stands, so the
 * cart can say "paid" or "still processing" without inventing an outcome.
 */
export async function clientOrderStatusAction(
  slug: string,
  orderNumber: string,
): Promise<{ error: string } | { ok: true; status: "PAID" | "PENDING" | "FAILED"; pointsEarned: number; totalCents: number }> {
  if (!validArgs(args([arg.slug, arg.orderNumber]), [slug, orderNumber])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();
  const order = await db.order.findFirst({
    where: { orderNumber, customerProfileId: user.customerProfileId! },
    select: { status: true, totalCents: true, id: true },
  });
  if (!order) return clientError(user.id, "orderGone");
  const points = await db.loyaltyTransaction.findFirst({ where: { relatedOrderId: order.id, type: "EARNED" }, select: { points: true } });
  revalidateClient(slug);
  return {
    ok: true,
    status: order.status === "PAID" ? "PAID" : order.status === "PENDING" ? "PENDING" : "FAILED",
    pointsEarned: points?.points ?? 0,
    totalCents: order.totalCents,
  };
}

/**
 * The receipt for one of this client's own orders: the lines, what came off,
 * what they paid and how, and where their points stand after it.
 *
 * Read-only, and it decides nothing — clientOrderStatusAction is still what
 * says whether the payment landed. This exists because the result screen owes
 * the client an account of the order, and reading it back is not the same
 * question as "did it go through".
 */
export async function clientOrderReceiptAction(
  orderNumber: string,
): Promise<
  | { error: string }
  | {
      ok: true;
      email: string | null;
      firstName: string;
      lines: { name: string; quantity: number; totalCents: number }[];
      discountCents: number;
      discountTitle: string | null;
      creditAppliedCents: number;
      loyaltyDiscountCents: number;
      totalCents: number;
      /** The VAT contained in what was charged — a share of it, never added. */
      vatCents: number;
      /** "ideal", "card", "klarna" — as the provider named it. */
      paymentMethod: string | null;
      pointsEarned: number;
      pointsBalance: number;
      nextReward: { name: string; pointsCost: number } | null;
      /** Items this order left the client to collect at the desk. */
      itemsToCollect: number;
      /** Treatments in this order the clinic gave a booking page. */
      toBook: { name: string; url: string }[];
    }
> {
  if (!validArgs(args([arg.orderNumber]), [orderNumber])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();
  const order = await db.order.findFirst({
    where: { orderNumber, customerProfileId: user.customerProfileId! },
    select: {
      id: true,
      discountCents: true,
      creditAppliedCents: true,
      loyaltyDiscountCents: true,
      totalCents: true,
      taxCents: true,
      promotion: { select: { title: true } },
      items: { select: { name: true, quantity: true, totalCents: true, service: { select: { schedulingUrl: true } } } },
      payments: { where: { status: "SUCCEEDED" }, orderBy: { createdAt: "desc" }, take: 1, select: { method: true, provider: true } },
    },
  });
  if (!order) return clientError(user.id, "orderGone");

  const [profile, points, rewards, itemsToCollect] = await Promise.all([
    db.customerProfile.findFirst({ where: { id: user.customerProfileId! }, select: { firstName: true, loyaltyPointsBalance: true, user: { select: { email: true } } } }),
    db.loyaltyTransaction.findFirst({ where: { relatedOrderId: order.id, type: "EARNED" }, select: { points: true } }),
    db.loyaltyReward.findMany({ where: { active: true }, orderBy: { pointsCost: "asc" }, select: { name: true, pointsCost: true } }),
    db.redeemableItem.count({ where: { orderId: order.id, status: "AVAILABLE" } }),
  ]);

  const balance = profile?.loyaltyPointsBalance ?? 0;
  const payment = order.payments[0] ?? null;

  return {
    ok: true,
    email: profile?.user.email ?? null,
    firstName: profile?.firstName ?? "",
    lines: order.items.map((i) => ({ name: i.name, quantity: i.quantity, totalCents: i.totalCents })),
    discountCents: order.discountCents,
    discountTitle: order.promotion?.title ?? null,
    creditAppliedCents: order.creditAppliedCents,
    loyaltyDiscountCents: order.loyaltyDiscountCents,
    totalCents: order.totalCents,
    // Stored when the order was placed, so an old order still shows what
    // actually happened rather than today's rate applied to yesterday.
    vatCents: order.taxCents,
    paymentMethod: payment?.method ?? (payment?.provider === "ACCOUNT_CREDIT" ? "credit" : null),
    pointsEarned: points?.points ?? 0,
    pointsBalance: balance,
    nextReward: rewards.find((r) => r.pointsCost > balance) ?? null,
    itemsToCollect,
    // One Book button per treatment that has a page to book on; an order with
    // none of them leads with the items instead.
    toBook: order.items
      .filter((i) => !!i.service?.schedulingUrl)
      .map((i) => ({ name: i.name, url: i.service!.schedulingUrl! })),
  };
}

/**
 * Giving some of your sessions to someone else.
 *
 * It happens at once and cannot be undone, so every reason to refuse is
 * settled before anything moves — see canGiveSessions. The receiver must
 * already have an account at the same clinic: this creates sessions, it does
 * not invite anybody, and sending a stranger a package they cannot reach
 * would be worse than saying no.
 *
 * The sessions keep the giver's end date. They were bought on a day and that
 * is when they run out; passing them on does not buy more time.
 */
export async function clientGiveSessionsAction(
  slug: string,
  customerPackageId: string,
  sessions: number,
  contact: string,
): Promise<{ error: string } | { ok: true; name: string; sessions: number; remaining: number }> {
  if (!validArgs(args([arg.slug, arg.id, arg.int(1, 999), arg.text(254)]), [slug, customerPackageId, sessions, contact])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();
  const giverId = user.customerProfileId!;

  const owned = await db.customerPackage.findFirst({
    where: { id: customerPackageId, customerProfileId: giverId },
    select: {
      id: true,
      remainingUses: true,
      expiresAt: true,
      packageId: true,
      status: true,
      package: { select: { name: true, transferable: true } },
    },
  });
  if (!owned) return clientError(user.id, "sessionsNotYours");

  // Found by email or phone, and only inside this clinic — a client of
  // another clinic is not a client of this one.
  //
  // The answer says whether the contact is a client here. That is accepted,
  // not overlooked (docs/security/review-2026-11-pass2.md, A-12): the giver
  // has to know whether the gift went through, only a client holding a
  // transferable package can ask, and only about this clinic.
  const needle = contact.trim();
  if (!needle) return clientError(user.id, "contactRequired");
  const receiver = await db.customerProfile.findFirst({
    where: needle.includes("@")
      ? { user: { email: { equals: needle, mode: "insensitive" } } }
      : { phone: { equals: needle } },
    select: { id: true, firstName: true },
  });

  const allowed = canGiveSessions({
    transferable: owned.package.transferable,
    remainingUses: owned.remainingUses,
    requested: sessions,
    expiresAt: owned.expiresAt,
    giverProfileId: giverId,
    receiverProfileId: receiver?.id ?? null,
  });
  if (!allowed.ok) return clientError(user.id, GIVE_REFUSAL[allowed.reason], { max: owned.remainingUses });

  if (!receiver) {
    return clientError(user.id, "recipientNotFound", { clinic: slug });
  }

  // Both sides in one transaction: sessions must never be in two places, nor
  // in none. The giver's count is decremented conditionally, so two taps at
  // once cannot give the same session twice.
  const moved = await rawDb.$transaction(async (tx) => {
    const taken = await tx.customerPackage.updateMany({
      where: { id: owned.id, customerProfileId: giverId, remainingUses: { gte: sessions } },
      data: { remainingUses: { decrement: sessions } },
    });
    if (taken.count === 0) return null;

    const after = await tx.customerPackage.findUniqueOrThrow({ where: { id: owned.id }, select: { remainingUses: true, tenantId: true } });
    if (after.remainingUses === 0) {
      await tx.customerPackage.update({ where: { id: owned.id }, data: { status: "TRANSFERRED" } });
    }

    await tx.customerPackage.create({
      data: {
        tenantId: after.tenantId,
        customerProfileId: receiver.id,
        packageId: owned.packageId,
        remainingUses: sessions,
        totalUses: sessions,
        // The end date travels with the sessions, unchanged.
        expiresAt: owned.expiresAt,
        receivedFromCustomerProfileId: giverId,
        receivedAt: new Date(),
      } as never,
    });

    return after.remainingUses;
  });

  if (moved === null) return clientError(user.id, "sessionsGone");

  // Both clients' Items tab shows this, and the clinic can see who moved what.
  await writeAuditLog({
    tenantId: user.tenantId!,
    actorUserId: user.id,
    actorType: "SYSTEM",
    action: "package.sessions.given",
    entityType: "CustomerPackage",
    entityId: owned.id,
    metadata: { packageName: owned.package.name, sessions, fromCustomerProfileId: giverId, toCustomerProfileId: receiver.id },
  });

  await notifySessionsReceived(receiver.id, owned.package.name, sessions).catch(() => undefined);

  revalidateClient(slug);
  return { ok: true, name: owned.package.name, sessions, remaining: moved };
}

/** The client gave up in the Payment Element: let the stock and points go. */
export async function clientAbandonOrderAction(slug: string, orderNumber: string): Promise<{ ok: true }> {
  if (!validArgs(args([arg.slug, arg.orderNumber]), [slug, orderNumber])) throw new InvalidActionArgsError();
  const { db, user } = await requireCustomerContext();
  const order = await db.order.findFirst({ where: { orderNumber, customerProfileId: user.customerProfileId! }, select: { id: true } });
  if (order) await releaseFailedOrder(db, order.id, "cancelled by the client");
  revalidateClient(slug);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Rewards
// ---------------------------------------------------------------------------

export async function clientRedeemRewardAction(
  slug: string,
  rewardId: string,
): Promise<{ error: string } | { ok: true; code: string; name: string }> {
  if (!validArgs(args([arg.slug, arg.id]), [slug, rewardId])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();

  const reward = await db.loyaltyReward.findFirst({ where: { id: rewardId, active: true } });
  if (!reward) return clientError(user.id, "rewardUnavailable");

  const profile = await db.customerProfile.findFirst({ where: { id: user.customerProfileId! } });
  if ((profile?.loyaltyPointsBalance ?? 0) < reward.pointsCost) {
    return clientError(user.id, "needMorePoints", { count: reward.pointsCost - (profile?.loyaltyPointsBalance ?? 0) });
  }

  try {
    await adjustLoyaltyPoints(db, {
      customerProfileId: user.customerProfileId!,
      points: -reward.pointsCost,
      type: "REDEEMED",
      reason: `Redeemed reward: ${reward.name}`,
      relatedRewardId: reward.id,
    });
  } catch (err) {
    // Another redemption spent the points between the check above and now.
    if (err instanceof InsufficientPointsError) return clientError(user.id, "pointsSpent");
    throw err;
  }

  const code = `RW-${nanoid(6).toUpperCase()}`;

  await db.notification.create({
    data: {
      customerProfileId: user.customerProfileId!,
      title: "Reward redeemed",
      body: `${reward.name} — show code ${code} at the clinic.`,
      type: "LOYALTY",
    } as never,
  });

  await recordActivity(db, {
    type: "REWARD_REDEEMED",
    customerProfileId: user.customerProfileId,
    summary: `Redeemed ${reward.name}`,
    points: -reward.pointsCost,
  });
  revalidateClient(slug);
  return { ok: true, code, name: reward.name };
}


/**
 * Google review — awarded once per client when they open the clinic's review
 * page from the app. A review can't be verified from here, so this rewards
 * the visit, once, like the referral bonus below.
 */
/**
 * Awards a bonus a client can have once, and says whether this call did.
 *
 * The check and the award happen under a lock on the client's own row, so
 * simultaneous claims queue and only the first finds nothing there yet.
 * Without it, 20 requests at once gave 18 referral bonuses
 * (docs/security/review-2026-11-pass2.md, P-4).
 */
async function claimOnceOnlyBonus(db: TenantDb, tenantId: string, customerProfileId: string, points: number, reason: string): Promise<boolean> {
  return rawDb.$transaction(
    async (tx) => {
      if (!(await lockRow(tx, "CustomerProfile", customerProfileId, tenantId))) return false;
      const already = await tx.loyaltyTransaction.findFirst({ where: { tenantId, customerProfileId, reason }, select: { id: true } });
      if (already) return false;
      await adjustLoyaltyPoints(db, { customerProfileId, points, type: "EARNED", reason }, { tx, tenantId });
      return true;
    },
    LOCKED_CLAIM,
  );
}

export async function clientReviewAction(slug: string): Promise<{ error: string } | { ok: true; points: number }> {
  if (!validArgs(args([arg.slug]), [slug])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();

  const [programme, settings] = await Promise.all([
    db.loyaltyProgramme.findFirst({ where: {} }),
    db.tenantSettings.findFirst({ where: {}, select: { googleReviewUrl: true } }),
  ]);
  const award = programme?.active && settings?.googleReviewUrl ? programme.reviewPoints : 0;
  if (award <= 0) return clientError(user.id, "reviewNotRewarded");

  if (!(await claimOnceOnlyBonus(db, user.tenantId!, user.customerProfileId!, award, "Google review"))) {
    return clientError(user.id, "reviewClaimed");
  }

  await recordActivity(db, { type: "REVIEW", customerProfileId: user.customerProfileId, summary: "Opened the Google review page", points: award });
  revalidateClient(slug);
  return { ok: true, points: award };
}

/** Referral share — awarded once, tracked through the loyalty ledger. */
export async function clientReferralAction(slug: string): Promise<{ error: string } | { ok: true; points: number }> {
  if (!validArgs(args([arg.slug]), [slug])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();

  const programme = await db.loyaltyProgramme.findFirst({ where: {} });
  const award = programme?.referralPoints ?? 0;
  if (award <= 0) return clientError(user.id, "referralOff");

  if (!(await claimOnceOnlyBonus(db, user.tenantId!, user.customerProfileId!, award, "Referral shared"))) {
    return clientError(user.id, "referralClaimed");
  }

  await recordActivity(db, { type: "REFERRAL", customerProfileId: user.customerProfileId, summary: "Shared a referral link", points: award });
  revalidateClient(slug);
  return { ok: true, points: award };
}

// ---------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------

export type JoinPlanResult =
  | { error: string }
  /** The mock provider settled it on the spot; there is nothing to confirm. */
  | { ok: true; name: string; paid: true }
  /** The client confirms the first invoice in the Payment Element. */
  | {
      ok: true;
      name: string;
      paid: false;
      membershipId: string;
      payment: { clientSecret: string; publishableKey: string | null; stripeAccountId: string };
      firstPaymentCents: number;
    };

/**
 * Joining a plan.
 *
 * The membership is created PENDING and gives nothing — no benefits, no
 * included credit — until Stripe says the first invoice is paid. The
 * subscription itself lives on the clinic's own connected account, so the
 * clinic bills its own members and sees them in its own dashboard, and the
 * platform's cut rides on each invoice as an application fee.
 */
function alreadyAMember(userId: string, status: string): Promise<{ error: string }> {
  return clientError(userId, status === "PENDING" ? "alreadyMemberPending" : "alreadyMember");
}

/**
 * Creates the client's membership unless one already holds their slot.
 *
 * Checked and created under a lock on the client's row: ten simultaneous
 * "join" requests used to make ten memberships, and on Stripe ten
 * subscriptions (docs/security/review-2026-11-pass2.md, P-5).
 */
async function createMembershipOnce(
  tenantId: string,
  customerProfileId: string,
  data: Record<string, unknown>,
): Promise<{ id: string } | { held: string }> {
  return rawDb.$transaction(async (tx) => {
    if (!(await lockRow(tx, "CustomerProfile", customerProfileId, tenantId))) throw new Error("Customer not found.");
    const existing = await tx.customerMembership.findFirst({
      where: { tenantId, customerProfileId, status: { in: [...MEMBERSHIP_HOLDS_SLOT] } },
      select: { status: true },
    });
    if (existing) return { held: existing.status };
    return tx.customerMembership.create({ data: { ...data, tenantId, customerProfileId } as never, select: { id: true } });
  }, LOCKED_CLAIM);
}

export async function clientJoinPlanAction(slug: string, planId: string): Promise<JoinPlanResult> {
  if (!validArgs(args([arg.slug, arg.id]), [slug, planId])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();

  const plan = await db.membershipPlan.findFirst({ where: { id: planId, active: true } });
  if (!plan) return clientError(user.id, "planUnavailable");

  const existing = await db.customerMembership.findFirst({
    where: { customerProfileId: user.customerProfileId!, status: { in: [...MEMBERSHIP_HOLDS_SLOT] } },
    select: { id: true, status: true },
  });
  if (existing) return alreadyAMember(user.id, existing.status);

  const currency = await tenantCurrency(db);
  const payment = await clinicPaymentMode(user.tenantId!);
  // Decided before anything is written: no membership row for a clinic that
  // cannot take the payment that is supposed to keep it alive.
  if (payment.mode === "blocked") return clientError(user.id, "paymentsBlocked");

  const now = new Date();
  const end = addCalendarMonths(await clinicZone(db), now, plan.billingFrequency === "MONTHLY" ? 1 : 12);

  if (payment.mode === "stripe") {
    const clinic = await rawDb.tenant.findUniqueOrThrow({
      where: { id: user.tenantId! },
      select: { id: true, membershipFeePercent: true },
    });
    const profile = await db.customerProfile.findFirstOrThrow({
      where: { id: user.customerProfileId! },
      select: { id: true, stripeCustomerId: true, firstName: true, lastName: true, user: { select: { email: true } } },
    });

    // Created first, so its id can key the subscription, and under the lock,
    // so simultaneous joins make one membership and one subscription.
    const claim = await createMembershipOnce(user.tenantId!, user.customerProfileId!, {
      membershipPlanId: plan.id,
      status: "PENDING",
      startedAt: now,
      currentPeriodStart: now,
      currentPeriodEnd: end,
      nextBillingAt: end,
      creditBalanceCents: 0,
    });
    if ("held" in claim) return alreadyAMember(user.id, claim.held);
    const membership = claim;

    try {
      const account = { id: clinic.id, stripeAccountId: payment.stripeAccountId, membershipFeePercent: clinic.membershipFeePercent };
      const stripeCustomerId = await ensureStripeCustomer(account, {
        id: profile.id,
        stripeCustomerId: profile.stripeCustomerId,
        firstName: profile.firstName,
        lastName: profile.lastName,
        email: profile.user?.email ?? null,
      });
      const priceId = await ensureStripePrice(account, plan, currency);
      const handoff = await createMembershipSubscription({
        clinic: account,
        stripeCustomerId,
        priceId,
        membershipId: membership.id,
        planId: plan.id,
        customerProfileId: profile.id,
      });

      await db.customerMembership.updateMany({
        where: { id: membership.id },
        data: {
          stripeSubscriptionId: handoff.subscriptionId,
          currentPeriodStart: handoff.currentPeriodStart,
          currentPeriodEnd: handoff.currentPeriodEnd,
          nextBillingAt: handoff.currentPeriodEnd,
        },
      });

      if (!handoff.clientSecret) {
        // Nothing to pay — a free or trial plan. Stripe still sends
        // invoice.paid, which is what will activate it.
        revalidateClient(slug);
        return { ok: true, name: plan.name, paid: false, membershipId: membership.id, payment: { clientSecret: "", publishableKey: handoff.publishableKey, stripeAccountId: handoff.stripeAccountId }, firstPaymentCents: plan.priceCents };
      }

      revalidateClient(slug);
      return {
        ok: true,
        name: plan.name,
        paid: false,
        membershipId: membership.id,
        payment: {
          clientSecret: handoff.clientSecret,
          publishableKey: handoff.publishableKey,
          stripeAccountId: handoff.stripeAccountId,
        },
        firstPaymentCents: plan.priceCents,
      };
    } catch (err) {
      await reportCaught(err, "membership:start", { plan: planId, client: user.customerProfileId });
      // Nothing was charged, so leave nothing behind that looks like a
      // membership: the slot has to be free for them to try again.
      await db.customerMembership.updateMany({ where: { id: membership.id }, data: { status: "CANCELLED", cancelledAt: new Date() } });
      return clientError(user.id, "membershipStartFailed");
    }
  }

  // No Stripe keys on this deployment: the mock provider settles immediately,
  // which is what keeps local development and the demo usable.
  const sub = await getPaymentProvider().createSubscription({
    customerRef: user.customerProfileId!,
    planRef: plan.name,
    amountCents: plan.priceCents,
    currency,
    intervalMonths: plan.billingFrequency === "MONTHLY" ? 1 : 12,
  });

  const claim = await createMembershipOnce(user.tenantId!, user.customerProfileId!, {
    membershipPlanId: plan.id,
    status: "ACTIVE",
    startedAt: now,
    currentPeriodStart: now,
    currentPeriodEnd: end,
    nextBillingAt: end,
    creditBalanceCents: plan.includedCreditCents,
    stripeSubscriptionId: sub.providerSubscriptionId,
  });
  if ("held" in claim) return alreadyAMember(user.id, claim.held);
  const membership = claim;

  await db.membershipBillingEvent.create({
    data: {
      customerMembershipId: membership.id,
      type: "CHARGE",
      amountCents: plan.priceCents,
      description: `${plan.name} — first period`,
      occurredAt: now,
    } as never,
  });

  // Same as the paid path, where invoice.paid does this: the included credit
  // is spendable money in the client's balance, not a number on a membership.
  if (plan.includedCreditCents > 0) {
    await adjustAccountCredit(db, {
      customerProfileId: user.customerProfileId!,
      amountCents: plan.includedCreditCents,
      type: "MEMBERSHIP_GRANT",
      reason: `${plan.name} credit for this period`,
    });
  }

  await recordActivity(db, {
    type: "MEMBERSHIP_JOINED",
    customerProfileId: user.customerProfileId,
    summary: `Joined ${plan.name}`,
    amountCents: plan.priceCents,
  });
  revalidateClient(slug);
  return { ok: true, name: plan.name, paid: true };
}

export async function clientCancelPlanAction(slug: string): Promise<{ error: string } | { ok: true }> {
  if (!validArgs(args([arg.slug]), [slug])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();

  const membership = await db.customerMembership.findFirst({
    where: { customerProfileId: user.customerProfileId!, status: { in: [...MEMBERSHIP_HOLDS_SLOT] } },
  });
  if (!membership) return clientError(user.id, "noMembership");

  if (membership.stripeSubscriptionId) {
    // On the clinic's own account, where the subscription was created. Asking
    // the platform account to cancel it would simply not find it.
    const clinic = await rawDb.tenant.findUnique({ where: { id: user.tenantId! }, select: { stripeAccountId: true } });
    if (clinic?.stripeAccountId && membership.stripeSubscriptionId.startsWith("sub_")) {
      try {
        await cancelMembershipSubscription(clinic.stripeAccountId, membership.stripeSubscriptionId);
      } catch (err) {
        await reportCaught(err, "membership:cancel", { membership: membership.id });
        return clientError(user.id, "cancelProviderFailed");
      }
    } else {
      await getPaymentProvider().cancelSubscription(membership.stripeSubscriptionId);
    }
  }

  await db.customerMembership.updateMany({
    where: { id: membership.id },
    data: { status: "CANCELLED", cancelledAt: new Date() },
  });
  await db.membershipBillingEvent.create({
    data: { customerMembershipId: membership.id, type: "STATUS_CHANGE", description: "Cancelled by client" } as never,
  });

  await recordActivity(db, { type: "MEMBERSHIP_CANCELLED", customerProfileId: user.customerProfileId, summary: "Cancelled their membership" });
  revalidateClient(slug);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Profile & account
// ---------------------------------------------------------------------------

/** What the profile form sends, by type only; the rules and their messages are below. */
const profileShape = z
  .object({
    firstName: arg.text(200),
    lastName: arg.text(200).optional(),
    phone: arg.text(80).optional(),
    birthdayDay: z.number().optional(),
    birthdayMonth: z.number().optional(),
    birthdayYear: z.number().optional(),
  })
  .strict();

const profileSchema = z
  .object({
    firstName: z.string().min(1, "firstNameRequired").max(80),
    lastName: z.string().max(80).optional(),
    phone: z.string().max(40).optional(),
    // The year is optional: a clinic needs the day to send a greeting, and
    // asking someone's age to do it is a different thing entirely.
    birthdayDay: z.coerce.number().int().min(1).max(31).optional(),
    birthdayMonth: z.coerce.number().int().min(1).max(12).optional(),
    birthdayYear: z.coerce.number().int().min(1900).max(new Date().getUTCFullYear()).optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    const hasDay = p.birthdayDay !== undefined;
    const hasMonth = p.birthdayMonth !== undefined;
    if (hasDay !== hasMonth) {
      ctx.addIssue({ code: "custom", path: ["birthdayDay"], message: "birthdayPartial" });
      return;
    }
    if (hasDay && hasMonth) {
      // 31 February is a typo, not a birthday. Checked against a leap year so
      // 29 February is accepted.
      const probe = new Date(Date.UTC(2024, p.birthdayMonth! - 1, p.birthdayDay!));
      if (probe.getUTCMonth() !== p.birthdayMonth! - 1) {
        ctx.addIssue({ code: "custom", path: ["birthdayDay"], message: "dateInvalid" });
      }
    }
  });

export async function clientSaveProfileAction(
  slug: string,
  input: { firstName: string; lastName?: string; phone?: string; birthdayDay?: number; birthdayMonth?: number; birthdayYear?: number },
): Promise<{ error: string } | { ok: true }> {
  if (!validArgs(args([arg.slug, profileShape]), [slug, input])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();

  const parsed = profileSchema.safeParse(input);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message;
    return clientError(user.id, message === "firstNameRequired" || message === "birthdayPartial" || message === "dateInvalid" ? message : "invalidInput");
  }

  // Stored as a date at UTC midnight; without a year, a leap-safe placeholder
  // that keeps the day and month exactly as typed.
  const { birthdayDay, birthdayMonth, birthdayYear } = parsed.data;
  const dateOfBirth =
    birthdayDay && birthdayMonth ? new Date(Date.UTC(birthdayYear ?? 1904, birthdayMonth - 1, birthdayDay)) : null;

  await db.customerProfile.updateMany({
    where: { id: user.customerProfileId! },
    data: {
      firstName: parsed.data.firstName,
      lastName: parsed.data.lastName ?? "",
      phone: parsed.data.phone || null,
      dateOfBirth,
    },
  });

  revalidateClient(slug);
  return { ok: true };
}

const SUPPORTED_CLIENT_LOCALES = ["nl", "en"] as const;

/**
 * Profile > Account > Language. Only the client's own choice ever writes
 * this — a later change to the clinic's TenantSettings.defaultClientLocale
 * must never move an existing client who already picked for themselves
 * (see lib/locale.ts).
 */
export async function clientSaveLocaleAction(slug: string, locale: string): Promise<{ error: string } | { ok: true }> {
  if (!validArgs(args([arg.slug, arg.text(10)]), [slug, locale])) return { error: INVALID_REQUEST };
  const { user } = await requireCustomerContext();
  if (!(SUPPORTED_CLIENT_LOCALES as readonly string[]).includes(locale)) return clientError(user.id, "unsupportedLanguage");

  await rawDb.user.update({ where: { id: user.id }, data: { locale } });
  await setLocaleCookie(locale as AppLocale);

  revalidateClient(slug);
  return { ok: true };
}

/**
 * The four switches on the preferences screen, and nothing else.
 *
 * Strict, because what passes this is written straight onto the client's own
 * profile row. It used to be written unchecked: the argument was spread into
 * the update, so a request carrying `accountCreditBalanceCents` or
 * `loyaltyPointsBalance` alongside the four booleans set those too — a client
 * could give themselves credit (docs/security/review-2026-11.md, R-2).
 */
const CONSENT = z
  .object({ emailConsent: z.boolean(), smsConsent: z.boolean(), pushConsent: z.boolean(), marketingConsent: z.boolean() })
  .strict();

export async function clientSaveConsentAction(
  slug: string,
  consent: { emailConsent: boolean; smsConsent: boolean; pushConsent: boolean; marketingConsent: boolean },
): Promise<{ ok: true }> {
  if (!validArgs(args([arg.slug, CONSENT]), [slug, consent])) throw new InvalidActionArgsError();
  const { db, user } = await requireCustomerContext();
  await db.customerProfile.updateMany({
    where: { id: user.customerProfileId! },
    data: {
      emailConsent: consent.emailConsent,
      smsConsent: consent.smsConsent,
      pushConsent: consent.pushConsent,
      marketingConsent: consent.marketingConsent,
      // Their own decision, recorded as such: from here on, turning
      // notifications on again must not quietly opt them back into offers.
      marketingConsentChosenAt: new Date(),
      marketingConsentSource: "preferences",
    },
  });
  revalidateClient(slug);
  return { ok: true };
}

/**
 * The answer to the offers question ("Never miss a discount: send me offers and discounts"), asked after the client
 * turned notifications on (components/client-app/push.tsx).
 *
 * Yes is an explicit opt-in, recorded the way the Settings switch records
 * one. Not now is not an answer: consent stays off, nothing is marked as
 * decided, and the question waits 30 days (lib/offers-prompt.ts).
 */
export async function clientAnswerOffersPromptAction(slug: string, answer: "yes" | "not-now"): Promise<{ ok: true }> {
  if (!validArgs(args([arg.slug, z.enum(["yes", "not-now"])]), [slug, answer])) throw new InvalidActionArgsError();
  const { db, user } = await requireCustomerContext();
  const now = new Date();
  await db.customerProfile.updateMany({
    where: { id: user.customerProfileId! },
    data:
      answer === "yes"
        ? { marketingConsent: true, marketingConsentChosenAt: now, marketingConsentSource: "offers-prompt", offersPromptSnoozedUntil: null }
        : { offersPromptSnoozedUntil: new Date(now.getTime() + OFFERS_SNOOZE_MS) },
  });
  revalidateClient(slug);
  return { ok: true };
}

/**
 * What the browser may tell us about the notifications prompt: that it was
 * shown, and that the answer was no. "Turned on" is deliberately not here —
 * it is written by /api/push when a device actually subscribes, so it can't be
 * claimed without a subscription to show for it.
 */
const promptEvent = z
  .object({
    kind: z.enum(["SHOWN", "NOT_NOW", "BLOCKED"]),
    surface: z.enum(["SHEET", "CARD", "INSTALL", "SETTINGS_HELP"]),
    stage: z.number().int().min(0).max(5),
  })
  .strict();

export async function clientRecordNotificationPromptAction(
  slug: string,
  input: z.input<typeof promptEvent>,
): Promise<{ ok: true } | { error: string }> {
  if (!validArgs(args([arg.slug, promptEvent]), [slug, input])) return { error: "invalid" };
  const parsed = promptEvent.safeParse(input);
  if (!parsed.success) return { error: "invalid" };

  const { db, user } = await requireCustomerContext();
  // Cheap, and fine for a person; the cap is for a script. A whole schedule is
  // a handful of events, so this is generous.
  const { ok } = await rateLimit(`prompt-event:${user.id}`, 30, 60 * 60 * 1000);
  if (!ok) return { error: "rate-limited" };

  await recordPromptEvent(db, { tenantId: user.tenantId!, customerProfileId: user.customerProfileId!, ...parsed.data });
  // A no changes what Home should show next, so Home reads it again.
  if (parsed.data.kind !== "SHOWN") revalidateClient(slug);
  return { ok: true };
}

/**
 * What the browser may tell us about the install nudge.
 *
 * Every kind here is something the browser genuinely witnessed: it showed the
 * nudge, the client tapped the button, the client said no, the browser
 * reported an install, or the app was opened installed. None of them is worth
 * forging — the worst a tampered call can do is make one clinic's own tally
 * wrong by one, for one client, and `requireCustomerContext` means it can
 * only ever be the caller's own client row.
 *
 * The origin is taken from the request, never from the argument: it decides
 * which of a clinic's two addresses this counts against, and a browser saying
 * "I installed from the clinic's domain" when it did not would silence the
 * nudge on an address the client never visited.
 */
const installEvent = z
  .object({
    kind: z.enum(["SHOWN", "STARTED", "ACCEPTED", "OPENED", "DISMISSED", "NEVER"]),
    os: z.enum(["IOS", "IPADOS", "ANDROID", "MACOS", "WINDOWS", "OTHER"]),
    browser: z.enum(["SAFARI", "CHROME", "EDGE", "SAMSUNG", "FIREFOX", "OPERA", "OTHER"]),
    stage: z.number().int().min(0).max(9),
  })
  .strict();

export async function clientRecordInstallEventAction(
  slug: string,
  input: z.input<typeof installEvent>,
): Promise<{ ok: true } | { error: string }> {
  if (!validArgs(args([arg.slug, installEvent]), [slug, input])) return { error: "invalid" };
  const parsed = installEvent.safeParse(input);
  if (!parsed.success) return { error: "invalid" };

  const { db, user } = await requireCustomerContext();
  const { ok } = await rateLimit(`install-event:${user.id}`, 30, 60 * 60 * 1000);
  if (!ok) return { error: "rate-limited" };

  const origin = await requestOrigin();
  if (!origin) return { error: "invalid" };

  await recordInstallEvent(db, {
    tenantId: user.tenantId!,
    customerProfileId: user.customerProfileId!,
    origin,
    ...parsed.data,
  });
  // Anything but an impression changes what Home should show next.
  if (parsed.data.kind !== "SHOWN") revalidateClient(slug);
  return { ok: true };
}

/**
 * Client-initiated account closure. Deactivates the login and clears
 * marketing consent rather than hard-deleting, so the clinic keeps the
 * financial and clinical history it is legally required to retain. The
 * deletion request itself is recorded in the audit log.
 *
 * Every membership that could still bill is ended first, immediately, on the
 * clinic's own Stripe account (decisions D1–D2: now, no refund of the current
 * period). A closed account can no longer sign in to cancel, so leaving a
 * subscription running would keep charging someone who has left. If Stripe
 * refuses, nothing is changed and the client is told; the account is never
 * closed while a subscription might still charge. Unused credit, items and
 * package sessions lapse with the account (D3); one last service email says
 * so (D4). The confirmation word is checked here too (lib/account-closure.ts).
 */
export async function clientDeleteAccountAction(slug: string, confirmation: string): Promise<{ ok: true } | { error: string }> {
  if (!validArgs(args([arg.slug, arg.text(40)]), [slug, confirmation])) return { error: INVALID_REQUEST };
  const { db, user } = await requireCustomerContext();
  if (!isDeleteConfirmation(confirmation)) return clientError(user.id, "deleteConfirm");

  const memberships = await db.customerMembership.findMany({
    where: { customerProfileId: user.customerProfileId!, status: { in: [...MEMBERSHIP_HOLDS_SLOT] } },
    select: { id: true, stripeSubscriptionId: true, membershipPlan: { select: { name: true } } },
  });
  if (memberships.length > 0) {
    const clinic = await rawDb.tenant.findUnique({ where: { id: user.tenantId! }, select: { stripeAccountId: true } });
    for (const m of memberships) {
      if (!m.stripeSubscriptionId) continue;
      try {
        if (clinic?.stripeAccountId && m.stripeSubscriptionId.startsWith("sub_")) {
          await cancelMembershipSubscription(clinic.stripeAccountId, m.stripeSubscriptionId);
        } else {
          await getPaymentProvider().cancelSubscription(m.stripeSubscriptionId);
        }
      } catch (err) {
        await reportCaught(err, "account-closure:membership", { membership: m.id });
        return clientError(user.id, "deleteMembershipFailed");
      }
    }
    const now = new Date();
    await db.customerMembership.updateMany({
      where: { id: { in: memberships.map((m) => m.id) } },
      data: { status: "CANCELLED", cancelledAt: now, cancelAtPeriodEnd: false },
    });
    for (const m of memberships) {
      await db.membershipBillingEvent.create({
        data: { customerMembershipId: m.id, type: "STATUS_CHANGE", description: "Cancelled: the client closed their account" } as never,
      });
    }
  }

  await db.customerProfile.updateMany({
    where: { id: user.customerProfileId! },
    data: { marketingConsent: false, emailConsent: false, smsConsent: false, pushConsent: false },
  });
  // Disabled accounts are refused on every request; sessionsValidAfter keeps
  // sessions from before the closure dead even if the account is reopened.
  await rawDb.user.update({ where: { id: user.id }, data: { status: "DISABLED", sessionsValidAfter: new Date() } });
  // And their devices. A push subscription outlives a session — it is the
  // phone's own address — so leaving it would keep reaching someone who asked
  // to be forgotten, long after they could sign in to say stop.
  await rawDb.pushSubscription.deleteMany({ where: { userId: user.id } });

  await writeAuditLog({
    tenantId: user.tenantId,
    actorUserId: user.id,
    actorType: "SYSTEM",
    action: "client.account_deletion_requested",
    entityType: "CustomerProfile",
    entityId: user.customerProfileId ?? undefined,
    reason: "Requested by client from the client app",
  });

  await sendAccountClosedEmail(user.id, user.tenantId!, memberships.map((m) => m.membershipPlan?.name).filter((n): n is string => !!n));

  revalidateClient(slug);
  return { ok: true };
}

/** The last, service-only email to a client who closed their account. Never fails the closure. */
async function sendAccountClosedEmail(userId: string, tenantId: string, planNames: string[]): Promise<void> {
  try {
    const [account, tenant] = await Promise.all([
      rawDb.user.findUnique({ where: { id: userId }, select: { email: true, locale: true, customerProfile: { select: { firstName: true } } } }),
      rawDb.tenant.findUnique({ where: { id: tenantId }, select: { name: true, branding: { select: { businessName: true, logoUrl: true, primaryColor: true } } } }),
    ]);
    if (!account?.email || !tenant) return;
    const name = tenant.branding?.businessName ?? tenant.name;
    const template = accountClosedEmail({
      branding: { name, logoUrl: tenant.branding?.logoUrl ?? null, color: tenant.branding?.primaryColor ?? null },
      firstName: account.customerProfile?.firstName ?? null,
      planNames,
      locale: account.locale === "en" ? "en" : "nl",
    });
    const result = await getEmailProvider().send({ to: account.email, subject: template.subject, body: template.text, html: template.html, from: senderFor(name) });
    logEmailSend("account_closed", result);
  } catch (err) {
    console.error("[account-closure] closing email not sent:", err instanceof Error ? err.message : err);
  }
}
