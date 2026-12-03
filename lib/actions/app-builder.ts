"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { nanoid } from "nanoid";
import { Prisma } from "@prisma/client";
import { rawDb } from "@/lib/db";
import {
  ActionError,
  formBool,
  formText,
  requireMerchantAction,
  runAction,
  type ActionResult,
  type MerchantRequirement,
} from "@/lib/merchant-action";
import type { TenantDb } from "@/lib/tenant-db";
import { isPromotionUsed, NO_USAGE, type PromotionUsage } from "@/lib/promotion-usage";
import { rolloutPlanPrice, type RolloutResult } from "@/lib/membership-price-rollout";
import { pricingOptionsSchema, toStoredPricingOptions, EMPTY_PRICING } from "@/lib/pricing-options";
import { recordPrice } from "@/lib/price-history";
import { assertTextIsPublishable } from "@/lib/text-check-guard";
import { sendCampaignNow } from "@/lib/campaign-send";
import { logMarketingSkip, marketingAudience, marketingWindowFor } from "@/lib/marketing";
import { instantFromLocal, isWithinWindow, nextSendableTime } from "@/lib/marketing-window";
import { arg, args, INVALID_REQUEST, validArgs } from "@/lib/action-args";

/**
 * Every create/edit/archive behind the App Builder tabs. Each action names the
 * clinic explicitly and is authorised by requireMerchantAction, so the clinic
 * owner, permitted staff, and an agency admin viewing the clinic all use the
 * same code path. Changes show up in the client app on its next request.
 */

export type ItemKind = "service" | "product" | "package" | "promotion" | "membershipPlan" | "reward" | "campaign";

/** The kinds as a schema, so an unknown kind is refused before it can index NEEDS. */
const itemKind = z.enum(["service", "product", "package", "promotion", "membershipPlan", "reward", "campaign"]);

const NEEDS: Record<ItemKind, MerchantRequirement> = {
  service: "catalog.manage",
  product: "catalog.manage",
  package: "catalog.manage",
  promotion: "promotions.create",
  membershipPlan: "memberships.manage",
  reward: "loyalty.adjust",
  campaign: "messages.send",
};

const LIVE_MEMBERSHIP = ["ACTIVE", "TRIAL", "PAST_DUE", "PAUSED"] as const;

// ---------------------------------------------------------------------------
// Field schemas
// ---------------------------------------------------------------------------

const toNumber = (v: unknown) =>
  v === undefined || v === null || v === "" ? undefined : Number(String(v).replace(",", "."));

const int = (label: string, min: number, max = 1_000_000) =>
  z.preprocess(
    toNumber,
    z
      .number({ required_error: `Enter ${label}`, invalid_type_error: `Enter ${label}` })
      .int("Use a whole number")
      .min(min, `Must be at least ${min}`)
      .max(max, `Must be at most ${max}`),
  );

const optionalInt = (label: string, min: number, max = 1_000_000) => int(label, min, max).optional();

/** Money typed as "49" or "49.50" (comma also accepted), stored as cents. */
const money = (label: string) =>
  z.preprocess(
    (v) => (v === undefined || v === "" ? undefined : String(v).replace(",", ".").trim()),
    z
      .string({ required_error: `Enter ${label}` })
      .regex(/^\d{1,7}(\.\d{1,2})?$/, "Enter an amount like 49 or 49.50")
      .transform((s) => Math.round(Number(s) * 100)),
  );

const name = (label = "a name") =>
  z.string({ required_error: `Enter ${label}` }).min(1, `Enter ${label}`).max(120, "Keep it under 120 characters");

const longText = z.string().max(5000, "Keep it under 5000 characters").optional();

/**
 * Only URLs our own upload endpoint produced, or https URLs (S3/R2 public
 * buckets). Blocks javascript:, data: and plain-http URLs from ending up in an
 * <img src> rendered to every client.
 */
const imageUrlString = z
  .string()
  .max(2048)
  .refine((v) => v.startsWith("/uploads/") || /^https:\/\/[^\s"'<>]+$/.test(v), "Upload the image again");
const imageUrl = imageUrlString.optional();

const fieldError = (field: string, message: string) => new z.ZodError([{ code: "custom", path: [field], message }]);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

async function revalidateMerchant(merchantId: string) {
  const tenant = await rawDb.tenant.findUnique({ where: { id: merchantId }, select: { slug: true } });
  revalidatePath(`/m/${merchantId}`, "layout");
  if (tenant) revalidatePath(`/app/${tenant.slug}`, "layout");
}

/** Maps a unique-constraint violation onto the field that caused it. */
function rethrowUnique(err: unknown, field: string, message: string): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw fieldError(field, message);
  throw err;
}

async function findOrCreateCategory(db: TenantDb, kind: "service" | "product", rawName: string): Promise<string> {
  const categoryName = rawName.trim();
  const where = { name: { equals: categoryName, mode: "insensitive" as const } };
  if (kind === "service") {
    const existing = await db.serviceCategory.findFirst({ where });
    if (existing) {
      if (!existing.active) await db.serviceCategory.updateMany({ where: { id: existing.id }, data: { active: true } });
      return existing.id;
    }
    return (await db.serviceCategory.create({ data: { name: categoryName } as never })).id;
  }
  const existing = await db.productCategory.findFirst({ where });
  if (existing) {
    if (!existing.active) await db.productCategory.updateMany({ where: { id: existing.id }, data: { active: true } });
    return existing.id;
  }
  return (await db.productCategory.create({ data: { name: categoryName } as never })).id;
}

function assertFound<T>(found: T | null | undefined): T {
  if (!found) throw new ActionError("That item no longer exists.");
  return found;
}

// ---------------------------------------------------------------------------
// Options the forms need (categories, services, products, tags)
// ---------------------------------------------------------------------------

export async function getAppBuilderOptionsAction(merchantId: string, kind: ItemKind) {
  if (!validArgs(args([arg.id, itemKind]), [merchantId, kind])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS[kind]);
    const { db } = ctx;
    const [serviceCategories, productCategories, services, products, tags, staff] = await Promise.all([
      db.serviceCategory.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
      db.productCategory.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
      db.service.findMany({ where: { archivedAt: null }, orderBy: { name: "asc" }, select: { id: true, name: true, priceCents: true } }),
      db.product.findMany({ where: { archivedAt: null }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
      db.catalogTag.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, icon: true, description: true } }),
      db.staffProfile.findMany({
        where: { active: true },
        orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
        select: { id: true, firstName: true, lastName: true, title: true },
      }),
    ]);
    return {
      // Names for the pickers that group by category; ids as well, because a
      // discount can cover a whole category.
      serviceCategories: serviceCategories.map((c) => c.name),
      productCategories: productCategories.map((c) => c.name),
      serviceCategoryOptions: serviceCategories,
      productCategoryOptions: productCategories,
      // For the notification preview, and for hiding the send controls from
      // someone who may write offers but not send messages.
      clinicName: (await rawDb.tenantBranding.findFirst({ where: { tenantId: merchantId }, select: { businessName: true } }))?.businessName ?? undefined,
      canSendMessages: ctx.user.permissions === "ALL" || ctx.user.permissions.includes("messages.send"),
      services,
      products,
      tags,
      staff: staff.map((p) => ({ id: p.id, name: `${p.firstName} ${p.lastName}`.trim(), title: p.title })),
    };
  });
}

// ---------------------------------------------------------------------------
// Load one item for editing
// ---------------------------------------------------------------------------

export async function getAppBuilderItemAction(merchantId: string, kind: ItemKind, id: string) {
  if (!validArgs(args([arg.id, itemKind, arg.id]), [merchantId, kind, id])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const { db } = await requireMerchantAction(merchantId, NEEDS[kind]);
    let item: object | null = null;
    switch (kind) {
      case "service":
        item = await db.service.findFirst({ where: { id }, include: SHOP_ITEM_INCLUDE });
        break;
      case "product":
        item = await db.product.findFirst({ where: { id }, include: SHOP_ITEM_INCLUDE });
        break;
      case "package":
        item = await db.package.findFirst({ where: { id }, include: { items: { select: { serviceId: true } } } });
        break;
      case "promotion":
        // With its scope, so editing an offer doesn't silently widen it back
        // to the whole shop.
        item = await db.promotion.findFirst({
          where: { id },
          include: {
            // So the delete button can say what will happen before it is
            // pressed, rather than explaining itself afterwards.
            _count: { select: { orders: true, redemptions: true, campaigns: true } },
            eligibility: { select: { productId: true, serviceId: true, productCategoryId: true, serviceCategoryId: true } },
            // So the form can say whether clients have already heard about it.
            campaigns: {
              where: { status: { in: ["SCHEDULED", "SENT"] } },
              orderBy: [{ sentAt: "desc" }, { scheduledAt: "desc" }],
              take: 3,
              select: { id: true, status: true, scheduledAt: true, sentAt: true, devicesReached: true, subject: true, body: true },
            },
          },
        });
        break;
      case "membershipPlan": {
        const plan = await db.membershipPlan.findFirst({ where: { id }, include: { benefits: { select: { description: true } } } });
        if (plan) {
          const activeMembers = await db.customerMembership.count({ where: { membershipPlanId: id, status: { in: [...LIVE_MEMBERSHIP] } } });
          item = { ...plan, activeMembers };
        }
        break;
      }
      case "reward":
        item = await db.loyaltyReward.findFirst({ where: { id } });
        break;
      case "campaign":
        item = await db.notificationCampaign.findFirst({ where: { id } });
        break;
    }
    // Dates cross the server/client boundary as ISO strings.
    return { item: JSON.parse(JSON.stringify(assertFound(item))) as Record<string, unknown> };
  });
}

// ---------------------------------------------------------------------------
// Fields shared by everything a clinic sells in its shop
//
// All of them are optional: the clinic decides what its product page shows —
// what to call a unit, how long it takes, who performs it, what clients should
// know before and after, what past clients looked like, and whether buying it
// needs a word with the clinic first.
// ---------------------------------------------------------------------------

const shortText = z.string().max(160, "Keep it under 160 characters").optional();

/** JSON carried in one hidden field, because the clinic edits a whole list at once. */
const jsonField = <T extends z.ZodTypeAny>(schema: T, fallback: z.infer<T>) =>
  z.preprocess((v) => {
    if (v === undefined || v === null || v === "") return fallback;
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v);
    } catch {
      return fallback;
    }
  }, schema);

const tagInputSchema = z.object({
  id: z.string().max(40).optional(),
  name: name("a tag name"),
  icon: z.string().max(40).optional(),
  description: shortText,
}).strict();

const clientResultSchema = z
  .object({
    beforeImageUrl: imageUrl,
    afterImageUrl: imageUrl,
    testimonial: longText,
  }).strict()
  // A row with nothing in it is dropped rather than saved as an empty result.
  .refine((r) => r.beforeImageUrl || r.afterImageUrl || r.testimonial, { message: "Add a photo or a testimonial" });

const shopItemSchema = z.object({
  unitLabel: shortText,
  schedulingUrl: z
    .string()
    .max(2048)
    .refine((v) => /^https?:\/\/[^\s"'<>]+$/.test(v), "Enter a link starting with https://")
    .optional(),
  maxQuantity: optionalInt("a maximum quantity", 1, 10_000),
  requiresConsultation: z.boolean(),
  consultationNotice: longText,
  cashBalanceBlocked: z.boolean(),
  practitionerId: z.string().max(40).optional(),
  pricingOptions: jsonField(pricingOptionsSchema, EMPTY_PRICING),
  tags: jsonField(z.array(tagInputSchema).max(12, "Up to 12 tags"), []),
  clientResults: jsonField(z.array(clientResultSchema).max(20, "Up to 20 results"), []),
}).strict();

type ShopItemInput = z.infer<typeof shopItemSchema>;

function readShopItemFields(fd: FormData): ShopItemInput {
  return shopItemSchema.parse({
    unitLabel: formText(fd, "unitLabel"),
    schedulingUrl: formText(fd, "schedulingUrl"),
    maxQuantity: formText(fd, "maxQuantity"),
    requiresConsultation: formBool(fd, "requiresConsultation"),
    consultationNotice: formText(fd, "consultationNotice"),
    cashBalanceBlocked: formBool(fd, "cashBalanceBlocked"),
    practitionerId: formText(fd, "practitionerId"),
    pricingOptions: formText(fd, "pricingOptions"),
    tags: formText(fd, "tags"),
    clientResults: formText(fd, "clientResults"),
  });
}

/** The columns on the item itself; tags and results are saved after it exists. */
async function shopItemColumns(db: TenantDb, data: ShopItemInput) {
  let practitionerId: string | null = null;
  if (data.practitionerId) {
    // Scoped lookup: a staff id from another clinic simply doesn't resolve.
    const staff = await db.staffProfile.findFirst({ where: { id: data.practitionerId }, select: { id: true } });
    if (!staff) throw fieldError("practitionerId", "That team member no longer works here.");
    practitionerId = staff.id;
  }
  return {
    unitLabel: data.unitLabel ?? null,
    schedulingUrl: data.schedulingUrl ?? null,
    maxQuantity: data.maxQuantity ?? null,
    requiresConsultation: data.requiresConsultation,
    consultationNotice: data.consultationNotice ?? null,
    cashBalanceBlocked: data.cashBalanceBlocked,
    practitionerId,
    pricingOptions: toStoredPricingOptions(data.pricingOptions) ?? Prisma.DbNull,
  };
}

/**
 * Tags and client results are replaced wholesale, so what is saved is exactly
 * what the clinic sees in the form. A tag the clinic typed is created once and
 * then shared by every item that uses it.
 */
async function saveTagsAndResults(db: TenantDb, kind: "service" | "product", itemId: string, data: ShopItemInput) {
  const link = kind === "service" ? { serviceId: itemId } : { productId: itemId };

  const tagIds: string[] = [];
  for (const tag of data.tags) {
    const existing = await db.catalogTag.findFirst({ where: { name: { equals: tag.name, mode: "insensitive" } } });
    let tagId: string;
    if (existing) {
      await db.catalogTag.updateMany({
        where: { id: existing.id },
        data: { icon: tag.icon ?? existing.icon, description: tag.description ?? existing.description },
      });
      tagId = existing.id;
    } else {
      tagId = (await db.catalogTag.create({ data: { name: tag.name, icon: tag.icon ?? "sparkle", description: tag.description ?? null } as never })).id;
    }
    if (!tagIds.includes(tagId)) tagIds.push(tagId);
  }
  await db.catalogItemTag.deleteMany({ where: link });
  for (const tagId of tagIds) await db.catalogItemTag.create({ data: { tagId, ...link } as never });

  await db.clientResult.deleteMany({ where: link });
  for (const [index, result] of data.clientResults.entries()) {
    await db.clientResult.create({
      data: {
        ...link,
        beforeImageUrl: result.beforeImageUrl ?? null,
        afterImageUrl: result.afterImageUrl ?? null,
        testimonial: result.testimonial ?? null,
        sortOrder: index,
      } as never,
    });
  }
}

const SHOP_ITEM_INCLUDE = {
  category: { select: { name: true } },
  itemTags: { include: { tag: true } },
  clientResults: { orderBy: { sortOrder: "asc" as const } },
} as const;

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

const serviceSchema = z.object({
  name: name(),
  categoryName: name("a category"),
  description: longText,
  prepInstructions: longText,
  aftercareInstructions: longText,
  durationMinutes: optionalInt("a duration", 1, 24 * 60),
  priceCents: money("a price"),
  imageUrl,
  taxable: z.boolean(),
  active: z.boolean(),
}).strict();

export async function saveServiceAction(merchantId: string, id: string | null, fd: FormData): Promise<ActionResult<{ id: string }>> {
  if (!validArgs(args([arg.id, arg.id.nullable(), arg.formData]), [merchantId, id, fd])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS.service);
    const data = serviceSchema.parse({
      name: formText(fd, "name"),
      // A clinic that never thinks about categories still gets a working shop.
      categoryName: formText(fd, "categoryName") ?? "General",
      description: formText(fd, "description"),
      prepInstructions: formText(fd, "prepInstructions"),
      aftercareInstructions: formText(fd, "aftercareInstructions"),
      durationMinutes: formText(fd, "durationMinutes"),
      priceCents: formText(fd, "price"),
      imageUrl: formText(fd, "imageUrl"),
      taxable: formBool(fd, "taxable"),
      active: formBool(fd, "active"),
    });
    const shared = readShopItemFields(fd);
    if (data.active) {
      // A treatment description has no deadline of its own, so urgency words
      // in one have nothing behind them.
      await assertTextIsPublishable({ name: { text: data.name, hasEndDate: false }, description: { text: data.description ?? "", hasEndDate: false } });
    }
    // A treatment is bought in the app and booked on the clinic's own page.
    // Without the link the client is left holding something they cannot use,
    // so it is refused here rather than discovered by them later.
    if (!shared.schedulingUrl) {
      throw new ActionError("Add the booking link to save.", { schedulingUrl: "Add the link clients use to book this treatment" });
    }
    const { categoryName, ...fields } = data;
    const values = {
      ...fields,
      ...(await shopItemColumns(ctx.db, shared)),
      categoryId: await findOrCreateCategory(ctx.db, "service", categoryName),
      description: fields.description ?? null,
      prepInstructions: fields.prepInstructions ?? null,
      aftercareInstructions: fields.aftercareInstructions ?? null,
      imageUrl: fields.imageUrl ?? null,
      // Something sold without a duration can still be bought, just not booked
      // into the calendar, so it keeps a nominal length.
      durationMinutes: fields.durationMinutes ?? 30,
    };

    let savedId: string;
    if (id) {
      assertFound(await ctx.db.service.findFirst({ where: { id, archivedAt: null } }));
      await ctx.db.service.updateMany({ where: { id, tenantId: merchantId }, data: values });
      savedId = id;
    } else {
      savedId = (await ctx.db.service.create({ data: values as never })).id;
    }
    await saveTagsAndResults(ctx.db, "service", savedId, shared);
    // Keep the price trail: a struck-through "was" has to be the lowest price
    // of the last 30 days, and that is only knowable from a record of changes.
    await recordPrice(ctx.db, { tenantId: ctx.merchantId, kind: "SERVICE", id: savedId, priceCents: values.priceCents });
    await ctx.audit(id ? "service.updated" : "service.created", "Service", savedId, { name: data.name });
    await revalidateMerchant(merchantId);
    return { id: savedId };
  });
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

const productSchema = z.object({
  name: name(),
  categoryName: name("a category"),
  description: longText,
  durationMinutes: optionalInt("a duration", 1, 24 * 60),
  prepInstructions: longText,
  aftercareInstructions: longText,
  priceCents: money("a price"),
  sku: z
    .string()
    .max(64, "Keep the SKU under 64 characters")
    .regex(/^[A-Za-z0-9._-]+$/, "Letters, numbers, dots, dashes and underscores only")
    .optional(),
  inventoryQuantity: int("the stock level", 0),
  images: z.array(imageUrlString).max(6, "Up to 6 images"),
  taxable: z.boolean(),
  active: z.boolean(),
}).strict();

export async function saveProductAction(merchantId: string, id: string | null, fd: FormData): Promise<ActionResult<{ id: string }>> {
  if (!validArgs(args([arg.id, arg.id.nullable(), arg.formData]), [merchantId, id, fd])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS.product);
    const data = productSchema.parse({
      name: formText(fd, "name"),
      // A clinic that never thinks about categories still gets a working shop.
      categoryName: formText(fd, "categoryName") ?? "General",
      description: formText(fd, "description"),
      durationMinutes: formText(fd, "durationMinutes"),
      prepInstructions: formText(fd, "prepInstructions"),
      aftercareInstructions: formText(fd, "aftercareInstructions"),
      priceCents: formText(fd, "price"),
      sku: formText(fd, "sku"),
      inventoryQuantity: formText(fd, "inventoryQuantity") ?? "0",
      images: fd.getAll("images").map(String).filter(Boolean),
      taxable: formBool(fd, "taxable"),
      active: formBool(fd, "active"),
    });
    const shared = readShopItemFields(fd);
    if (data.active) {
      await assertTextIsPublishable({ name: { text: data.name, hasEndDate: false }, description: { text: data.description ?? "", hasEndDate: false } });
    }
    const { categoryName, sku, ...rest } = data;
    const fields = {
      ...rest,
      ...(await shopItemColumns(ctx.db, shared)),
      durationMinutes: rest.durationMinutes ?? null,
      prepInstructions: rest.prepInstructions ?? null,
      aftercareInstructions: rest.aftercareInstructions ?? null,
    };
    const categoryId = await findOrCreateCategory(ctx.db, "product", categoryName);

    let savedId: string;
    try {
      if (id) {
        const existing = assertFound(await ctx.db.product.findFirst({ where: { id, archivedAt: null } }));
        await ctx.db.product.updateMany({
          where: { id: existing.id, tenantId: merchantId },
          data: { ...fields, categoryId, description: fields.description ?? null, sku: sku ?? existing.sku },
        });
        // Keep the stock ledger honest: a manual stock change is a movement.
        const delta = fields.inventoryQuantity - existing.inventoryQuantity;
        if (delta !== 0) {
          await ctx.db.inventoryTransaction.create({
            data: { productId: id, type: "ADJUSTMENT", quantityChange: delta, reason: "Stock set in App Builder" } as never,
          });
        }
        savedId = id;
      } else {
        savedId = (
          await ctx.db.product.create({
            data: {
              ...fields,
              categoryId,
              description: fields.description ?? null,
              sku: sku ?? `SKU-${nanoid(10).toUpperCase().replace(/[^A-Z0-9]/g, "0")}`,
            } as never,
          })
        ).id;
        if (fields.inventoryQuantity > 0) {
          await ctx.db.inventoryTransaction.create({
            data: { productId: savedId, type: "ADJUSTMENT", quantityChange: fields.inventoryQuantity, reason: "Opening stock" } as never,
          });
        }
      }
    } catch (err) {
      rethrowUnique(err, "sku", "Another product already uses this SKU");
    }
    await saveTagsAndResults(ctx.db, "product", savedId, shared);
    await recordPrice(ctx.db, { tenantId: ctx.merchantId, kind: "PRODUCT", id: savedId, priceCents: fields.priceCents });
    await ctx.audit(id ? "product.updated" : "product.created", "Product", savedId, { name: data.name });
    await revalidateMerchant(merchantId);
    return { id: savedId };
  });
}

// ---------------------------------------------------------------------------
// Custom plans (packages)
// ---------------------------------------------------------------------------

const packageSchema = z.object({
  name: name(),
  description: longText,
  priceCents: money("a price"),
  totalUses: int("the number of sessions", 1, 1000),
  expiryDays: optionalInt("an expiry", 1, 3650),
  transferable: z.boolean(),
  imageUrl,
  active: z.boolean(),
  serviceIds: z.array(z.string().min(1)).min(1, "Choose at least one treatment"),
}).strict();

export async function savePackageAction(merchantId: string, id: string | null, fd: FormData): Promise<ActionResult<{ id: string }>> {
  if (!validArgs(args([arg.id, arg.id.nullable(), arg.formData]), [merchantId, id, fd])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS.package);
    const data = packageSchema.parse({
      name: formText(fd, "name"),
      description: formText(fd, "description"),
      priceCents: formText(fd, "price"),
      totalUses: formText(fd, "totalUses"),
      expiryDays: formText(fd, "expiryDays"),
      transferable: formBool(fd, "transferable"),
      imageUrl: formText(fd, "imageUrl"),
      active: formBool(fd, "active"),
      serviceIds: [...new Set(fd.getAll("serviceIds").map(String).filter(Boolean))],
    });

    // Treatments must belong to this clinic.
    const owned = await ctx.db.service.count({ where: { id: { in: data.serviceIds }, archivedAt: null } });
    if (owned !== data.serviceIds.length) throw fieldError("serviceIds", "Choose treatments from this clinic");

    const { serviceIds, ...fields } = data;
    const values = {
      ...fields,
      description: fields.description ?? null,
      imageUrl: fields.imageUrl ?? null,
      expiryDays: fields.expiryDays ?? null,
    };

    let savedId: string;
    if (id) {
      assertFound(await ctx.db.package.findFirst({ where: { id, archivedAt: null } }));
      await ctx.db.package.updateMany({ where: { id, tenantId: merchantId }, data: values });
      savedId = id;
      // PackageItem has no tenant column; the package it hangs off was tenant-checked above.
      await rawDb.packageItem.deleteMany({ where: { packageId: id, package: { tenantId: merchantId } } });
    } else {
      savedId = (await ctx.db.package.create({ data: values as never })).id;
    }
    await rawDb.packageItem.createMany({ data: serviceIds.map((serviceId) => ({ packageId: savedId, serviceId, quantity: 1 })) });

    await ctx.audit(id ? "package.updated" : "package.created", "Package", savedId, { name: data.name });
    await revalidateMerchant(merchantId);
    return { id: savedId };
  });
}

// ---------------------------------------------------------------------------
// Offers (promotions)
// ---------------------------------------------------------------------------

/** The notify choice, read before the rest of the form is picked apart. */
function notifyModeOf(data: { notifyMode: string }): string {
  return data.notifyMode;
}

const promotionSchema = z
  .object({
    title: name("a title"),
    description: longText,
    imageUrl,
    // Wall-clock strings from the form, read in the clinic's timezone below.
    startAtLocal: z.string().trim().max(40).optional(),
    endAtLocal: z.string().trim().max(40).optional(),
    /** Ticked by default when creating: the offer starts the moment it saves. */
    startNow: z.boolean().default(false),
    discountType: z.enum(["PERCENT", "FIXED_AMOUNT"], { errorMap: () => ({ message: "Choose a discount type" }) }),
    discountValue: z.preprocess(
      toNumber,
      z.number({ invalid_type_error: "Enter a discount", required_error: "Enter a discount" }).positive("Enter a discount"),
    ),
    code: z
      .string()
      .max(32, "Keep the code under 32 characters")
      .regex(/^[A-Za-z0-9_-]+$/, "Letters, numbers, dashes and underscores only")
      .transform((c) => c.toUpperCase())
      .optional(),
    usageLimit: optionalInt("a usage limit", 1),
    perCustomerLimit: optionalInt("a per-client limit", 1),
    appOnly: z.boolean(),
    customerSegment: z.enum(["ALL", "NEW", "MEMBERS", "NON_MEMBERS", "TAGGED"]),
    segmentTagId: z.string().optional(),
    active: z.boolean(),
    /** Applies itself in the client app, with no code to type. */
    autoApply: z.boolean(),
    /** Typed in currency units, stored in cents like every other amount. */
    minOrder: z.preprocess(toNumber, z.number().min(0).optional()),
    /** Blank means the whole shop; otherwise the ids it is limited to. */
    productIds: z.array(z.string()).default([]),
    serviceIds: z.array(z.string()).default([]),
    productCategoryIds: z.array(z.string()).default([]),
    serviceCategoryIds: z.array(z.string()).default([]),
    /** "none", "now" (or when the offer starts), or a time the clinic picked. */
    notifyMode: z.enum(["none", "now", "schedule"]).default("none"),
    notifyTitle: z.string().trim().max(60, "Keep the title under 60 characters").optional(),
    notifyBody: z.string().trim().max(200, "Keep the message under 200 characters").optional(),
    notifyAt: z.string().trim().max(40).optional(),
    /** Ticked by the clinic after being told this offer was announced before. */
    notifyAgain: z.boolean().default(false),
    /** Reaches clients who have already had their allowance today. */
    notifyIgnoreDailyLimit: z.boolean().default(false),
  }).strict()
  .superRefine((p, ctx) => {
    // The dates themselves are checked in the action, where the clinic's
    // timezone is known — "15:30" means nothing without one.
    if (p.discountType === "PERCENT" && (p.discountValue > 100 || !Number.isInteger(p.discountValue)))
      ctx.addIssue({ code: "custom", path: ["discountValue"], message: "A whole percentage from 1 to 100" });
    if (p.discountType === "FIXED_AMOUNT" && !/^\d+(\.\d{1,2})?$/.test(String(p.discountValue)))
      ctx.addIssue({ code: "custom", path: ["discountValue"], message: "Enter an amount like 10 or 10.50" });
    if (p.customerSegment === "TAGGED" && !p.segmentTagId) ctx.addIssue({ code: "custom", path: ["segmentTagId"], message: "Choose a tag" });

    if (p.notifyMode !== "none") {
      if (!p.notifyTitle) ctx.addIssue({ code: "custom", path: ["notifyTitle"], message: "Give the notification a title" });
      if (!p.notifyBody) ctx.addIssue({ code: "custom", path: ["notifyBody"], message: "Write the message" });
    }
    if (p.notifyMode === "schedule" && !p.notifyAt) {
      ctx.addIssue({ code: "custom", path: ["notifyAt"], message: "Pick a date and time" });
    }
  });

export async function savePromotionAction(merchantId: string, id: string | null, fd: FormData): Promise<ActionResult<{ id: string }>> {
  if (!validArgs(args([arg.id, arg.id.nullable(), arg.formData]), [merchantId, id, fd])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS.promotion);
    const data = promotionSchema.parse({
      title: formText(fd, "title"),
      description: formText(fd, "description"),
      imageUrl: formText(fd, "imageUrl"),
      startAtLocal: formText(fd, "startAtLocal"),
      endAtLocal: formText(fd, "endAtLocal"),
      startNow: formBool(fd, "startNow"),
      discountType: formText(fd, "discountType"),
      discountValue: formText(fd, "discountValue"),
      code: formText(fd, "code"),
      usageLimit: formText(fd, "usageLimit"),
      perCustomerLimit: formText(fd, "perCustomerLimit"),
      appOnly: formBool(fd, "appOnly"),
      customerSegment: formText(fd, "customerSegment") ?? "ALL",
      segmentTagId: formText(fd, "segmentTagId"),
      active: formBool(fd, "active"),
      autoApply: formBool(fd, "autoApply"),
      minOrder: formText(fd, "minOrder"),
      productIds: fd.getAll("productIds").map(String).filter(Boolean),
      serviceIds: fd.getAll("serviceIds").map(String).filter(Boolean),
      productCategoryIds: fd.getAll("productCategoryIds").map(String).filter(Boolean),
      serviceCategoryIds: fd.getAll("serviceCategoryIds").map(String).filter(Boolean),
      notifyMode: formText(fd, "notifyMode") ?? "none",
      notifyTitle: formText(fd, "notifyTitle"),
      notifyBody: formText(fd, "notifyBody"),
      notifyAt: formText(fd, "notifyAt"),
      notifyAgain: formBool(fd, "notifyAgain"),
      notifyIgnoreDailyLimit: formBool(fd, "notifyIgnoreDailyLimit"),
    });

    // The text check, enforced here and not only in the browser: the form is
    // where a clinic is told, this is where it is true. An offer that is not
    // live harms nobody, so only publishing is blocked — a draft can keep a
    // sentence somebody is still working on.
    if (data.active) {
      await assertTextIsPublishable({
        title: { text: data.title, hasEndDate: true },
        description: { text: data.description ?? "", hasEndDate: true },
        notifyTitle: { text: data.notifyTitle ?? "", hasEndDate: true },
        notifyBody: { text: data.notifyBody ?? "", hasEndDate: true },
      });
    }

    const tagged = data.customerSegment === "TAGGED";
    if (tagged && !(await ctx.db.customerTag.findFirst({ where: { id: data.segmentTagId } }))) throw fieldError("segmentTagId", "Choose a tag");

    // ---- the times, read in the clinic's own timezone ---------------------
    // A wall clock means nothing on its own: "15:30" is 13:30 UTC in
    // Amsterdam in summer and 14:30 in winter. Reading it on the server's
    // clock — UTC in production — is what made offers look like they started
    // two hours later than the clinic intended.
    const now = new Date();
    const window = await marketingWindowFor(merchantId);
    const zone = window.timeZone;

    // "Start immediately" is the honest default: the minutes spent filling in
    // the form must not leave the offer starting in the future.
    const startAt = data.startNow || !data.startAtLocal ? now : instantFromLocal(data.startAtLocal, zone);
    if (!startAt) throw fieldError("startAtLocal", "Choose a start date");
    const endAt = data.endAtLocal ? instantFromLocal(data.endAtLocal, zone) : null;
    if (!endAt) throw fieldError("endAtLocal", "Choose an end date");
    if (endAt <= startAt) throw fieldError("endAtLocal", "End must be after the start");

    // An offer whose start has just passed has started. Only a start still
    // genuinely ahead of us delays its own announcement.
    const startsLater = startAt.getTime() > now.getTime() + 60_000;

    let notifyWhen: Date | null = null;
    if (notifyModeOf(data) === "schedule") {
      notifyWhen = data.notifyAt ? instantFromLocal(data.notifyAt, zone) : null;
      if (!notifyWhen) throw fieldError("notifyAt", "Pick a date and time");
      if (notifyWhen.getTime() < now.getTime() - 60_000) throw fieldError("notifyAt", "That time has already passed");
      if (startsLater && notifyWhen.getTime() < startAt.getTime()) {
        // Announcing an offer before it can be used sends clients to a shop
        // that still shows the old price.
        throw fieldError("notifyAt", "The offer hasn't started yet at that time");
      }
    }

    // The scope is stored as eligibility rows, not on the promotion itself.
    const {
      productIds,
      serviceIds,
      productCategoryIds,
      serviceCategoryIds,
      minOrder,
      notifyMode,
      notifyTitle,
      notifyBody,
      notifyAgain,
      notifyIgnoreDailyLimit,
    } = data;

    // Written out rather than spread: the form carries three fields that are
    // not columns (the two wall clocks and "start immediately"), and listing
    // the row makes it obvious which is which.
    const values = {
      title: data.title,
      description: data.description ?? null,
      imageUrl: data.imageUrl ?? null,
      startAt,
      endAt,
      discountType: data.discountType,
      // Fixed amounts are typed in currency units and stored in cents.
      discountValue: data.discountType === "FIXED_AMOUNT" ? Math.round(data.discountValue * 100) : data.discountValue,
      code: data.code ?? null,
      usageLimit: data.usageLimit ?? null,
      perCustomerLimit: data.perCustomerLimit ?? null,
      appOnly: data.appOnly,
      customerSegment: data.customerSegment,
      segmentTagId: tagged ? (data.segmentTagId ?? null) : null,
      active: data.active,
      autoApply: data.autoApply,
      minOrderCents: minOrder ? Math.round(minOrder * 100) : null,
    };

    // Everything named has to belong to this clinic, so a stray id in the form
    // cannot discount someone else's catalogue.
    const scope = { productIds, serviceIds, productCategoryIds, serviceCategoryIds };
    const [products, services, productCategories, serviceCategories] = await Promise.all([
      scope.productIds.length ? ctx.db.product.findMany({ where: { id: { in: scope.productIds } }, select: { id: true } }) : [],
      scope.serviceIds.length ? ctx.db.service.findMany({ where: { id: { in: scope.serviceIds } }, select: { id: true } }) : [],
      scope.productCategoryIds.length ? ctx.db.productCategory.findMany({ where: { id: { in: scope.productCategoryIds } }, select: { id: true } }) : [],
      scope.serviceCategoryIds.length ? ctx.db.serviceCategory.findMany({ where: { id: { in: scope.serviceCategoryIds } }, select: { id: true } }) : [],
    ]);
    const eligibilityRows = [
      ...products.map((p) => ({ productId: p.id })),
      ...services.map((s) => ({ serviceId: s.id })),
      ...productCategories.map((c) => ({ productCategoryId: c.id })),
      ...serviceCategories.map((c) => ({ serviceCategoryId: c.id })),
    ];

    let savedId: string;
    try {
      if (id) {
        assertFound(await ctx.db.promotion.findFirst({ where: { id } }));
        await ctx.db.promotion.updateMany({ where: { id, tenantId: merchantId }, data: values });
        savedId = id;
      } else {
        savedId = (await ctx.db.promotion.create({ data: values as never })).id;
      }
      // Replaced wholesale: the form is the whole truth about the scope.
      await rawDb.promotionEligibility.deleteMany({ where: { promotionId: savedId, promotion: { tenantId: merchantId } } });
      if (eligibilityRows.length > 0) {
        await rawDb.promotionEligibility.createMany({ data: eligibilityRows.map((row) => ({ ...row, promotionId: savedId })) });
      }
    } catch (err) {
      rethrowUnique(err, "code", "Another offer already uses this code");
    }
    await ctx.audit(id ? "promotion.updated" : "promotion.created", "Promotion", savedId, { title: data.title });

    // ---- telling clients about it -----------------------------------------
    // Saving an offer and announcing one are separate jobs with separate
    // permissions: someone who may write offers but not send messages saves
    // the offer and is told the notification wasn't sent, rather than having
    // the whole save refused.
    let notified: { devices: number; scheduledFor: string | null; skippedNoPermission: boolean } | null = null;

    if (notifyMode !== "none") {
      const maySend = ctx.user.permissions === "ALL" || ctx.user.permissions.includes("messages.send");
      if (!maySend) {
        logMarketingSkip("staff member may not send messages (messages.send)", { clinic: merchantId, promotion: savedId, staff: ctx.user.id });
        notified = { devices: 0, scheduledFor: null, skippedNoPermission: true };
      } else {
        const already = await rawDb.notificationCampaign.findFirst({
          where: { tenantId: merchantId, promotionId: savedId, status: "SENT" },
          orderBy: { sentAt: "desc" },
          select: { sentAt: true },
        });
        if (already && !notifyAgain) {
          throw new ActionError(
            `Clients already got a notification for this offer on ${already.sentAt?.toLocaleDateString("en-US", { dateStyle: "medium", timeZone: zone })}. Tick "send it again" to send another.`,
          );
        }

        // A scheduled one that hasn't gone yet is replaced, not duplicated.
        await rawDb.notificationCampaign.updateMany({
          where: { tenantId: merchantId, promotionId: savedId, status: "SCHEDULED" },
          data: { status: "CANCELLED" },
        });

        // "Now" means when the offer starts, if that is genuinely still to
        // come — a start a few minutes ago is a start.
        const wanted = notifyWhen ?? (startsLater ? startAt : now);
        // Stored as chosen; the gate decides at send time whether the window
        // is open, so changing the hours later changes what happens to this.
        const later = wanted.getTime() > now.getTime() + 30_000;
        const closed = !isWithinWindow(now, window);
        const sendAt = wanted;

        // A notification about one product opens that product; anything wider
        // opens the shop.
        const onlyProduct = eligibilityRows.length === 1 && eligibilityRows[0] && "productId" in eligibilityRows[0] ? eligibilityRows[0].productId : null;

        const campaign = await rawDb.notificationCampaign.create({
          data: {
            tenantId: merchantId,
            name: data.title,
            channel: "PUSH",
            subject: notifyTitle ?? data.title,
            body: notifyBody ?? data.description ?? data.title,
            marketing: true,
            promotionId: savedId,
            productId: onlyProduct ?? null,
            // A personal offer is announced to that client alone.
            customerProfileId: (values as { customerProfileId?: string | null }).customerProfileId ?? null,
            ignoreDailyLimit: notifyIgnoreDailyLimit,
            scheduledAt: sendAt,
            status: later || closed ? "SCHEDULED" : "SENDING",
          },
          select: { id: true },
        });

        if (later || closed) {
          await ctx.audit("promotion.notify_scheduled", "Promotion", savedId, { campaignId: campaign.id, when: sendAt.toISOString() });
          // The "waiting until" the clinic sees comes from the window as it is now.
          notified = { devices: 0, scheduledFor: nextSendableTime(sendAt, window).toISOString(), skippedNoPermission: false };
        } else {
          const result = await sendCampaignNow(campaign.id, now);
          await ctx.audit("promotion.notified", "Promotion", savedId, { campaignId: campaign.id, devices: result.devices });
          notified = { devices: result.devices, scheduledFor: null, skippedNoPermission: false };
        }
      }
    }

    await revalidateMerchant(merchantId);
    return { id: savedId, notified };
  });
}

/**
 * How many of this clinic's clients a notification would actually reach:
 * their own clients, with a device, who left "Offers and discounts" on. Shown on
 * the offer form so a clinic knows whether it is talking to anybody.
 */
export async function offerAudienceCountAction(merchantId: string, customerProfileId?: string | null): Promise<ActionResult<{ clients: number }>> {
  if (!validArgs(args([arg.id, arg.id.nullish()]), [merchantId, customerProfileId])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    await requireMerchantAction(merchantId, NEEDS.promotion);
    const audience = await marketingAudience(merchantId, customerProfileId ?? null);
    return { clients: audience.length };
  });
}

// ---------------------------------------------------------------------------
// Membership plans
// ---------------------------------------------------------------------------

const planSchema = z.object({
  name: name(),
  description: longText,
  billingFrequency: z.enum(["MONTHLY", "ANNUAL"]),
  priceCents: money("a price"),
  includedCreditCents: money("included credit").optional(),
  serviceDiscountPercent: optionalInt("a treatment discount", 1, 100),
  productDiscountPercent: optionalInt("a product discount", 1, 100),
  priorityAccess: z.boolean(),
  minimumCommitmentMonths: optionalInt("a minimum term", 1, 60),
  cancellationPolicy: longText,
  pauseAllowed: z.boolean(),
  maxPauseMonths: optionalInt("a pause limit", 1, 12),
  active: z.boolean(),
  benefits: z
    .array(z.string().min(1).max(200, "Keep each benefit under 200 characters"))
    .max(20, "Up to 20 benefits"),
}).strict();

export async function saveMembershipPlanAction(
  merchantId: string,
  id: string | null,
  fd: FormData,
): Promise<ActionResult<{ id: string; priceRollout?: RolloutResult }>> {
  if (!validArgs(args([arg.id, arg.id.nullable(), arg.formData]), [merchantId, id, fd])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS.membershipPlan);
    const data = planSchema.parse({
      name: formText(fd, "name"),
      description: formText(fd, "description"),
      billingFrequency: formText(fd, "billingFrequency") ?? "MONTHLY",
      priceCents: formText(fd, "price"),
      includedCreditCents: formText(fd, "includedCredit"),
      serviceDiscountPercent: formText(fd, "serviceDiscountPercent"),
      productDiscountPercent: formText(fd, "productDiscountPercent"),
      priorityAccess: formBool(fd, "priorityAccess"),
      minimumCommitmentMonths: formText(fd, "minimumCommitmentMonths"),
      cancellationPolicy: formText(fd, "cancellationPolicy"),
      pauseAllowed: formBool(fd, "pauseAllowed"),
      maxPauseMonths: formText(fd, "maxPauseMonths"),
      active: formBool(fd, "active"),
      benefits: (formText(fd, "benefits") ?? "")
        .split("\n")
        .map((b) => b.trim())
        .filter(Boolean),
    });

    const { benefits, ...fields } = data;
    const values = {
      ...fields,
      includedCreditCents: fields.includedCreditCents ?? 0,
      description: fields.description ?? null,
      serviceDiscountPercent: fields.serviceDiscountPercent ?? null,
      productDiscountPercent: fields.productDiscountPercent ?? null,
      minimumCommitmentMonths: fields.minimumCommitmentMonths ?? null,
      cancellationPolicy: fields.cancellationPolicy ?? null,
      maxPauseMonths: fields.pauseAllowed ? (fields.maxPauseMonths ?? null) : null,
    };

    let savedId: string;
    let priceChanged = false;
    let moveExisting = false;
    let oldPriceCents = 0;
    if (id) {
      const existing = assertFound(await ctx.db.membershipPlan.findFirst({ where: { id, archivedAt: null } }));
      const members = await ctx.db.customerMembership.count({ where: { membershipPlanId: id, status: { in: [...LIVE_MEMBERSHIP] } } });
      priceChanged = existing.priceCents !== values.priceCents;

      // How often somebody is billed is the shape of the agreement, not a
      // number in it: moving a member from monthly to yearly is a different
      // deal, so it stays locked while anybody is on the plan.
      if (members > 0 && existing.billingFrequency !== values.billingFrequency) {
        throw fieldError("billingFrequency", `${members} client${members === 1 ? " is" : "s are"} on this plan, so the billing period can't change.`);
      }

      /**
       * A new price reaches new members by default. Moving the people already
       * on the plan is a separate decision, and a bigger one — it changes what
       * somebody already agreed to pay — so it is asked for explicitly rather
       * than following from the price field.
       *
       * No extra permission is checked here: editing a membership plan is
       * already governed by memberships.manage (see NEEDS), which is exactly
       * the permission this would call for. A second check would read as
       * though two were involved.
       */
      moveExisting = members > 0 && priceChanged && formBool(fd, "applyToExistingMembers");

      oldPriceCents = existing.priceCents;
      await ctx.db.membershipPlan.updateMany({ where: { id, tenantId: merchantId }, data: values });
      savedId = id;
      await rawDb.membershipBenefit.deleteMany({ where: { membershipPlanId: id, membershipPlan: { tenantId: merchantId } } });
    } else {
      savedId = (await ctx.db.membershipPlan.create({ data: values as never })).id;
    }
    if (benefits.length) {
      await rawDb.membershipBenefit.createMany({
        data: benefits.map((description) => ({ membershipPlanId: savedId, type: "OTHER" as const, description })),
      });
    }

    await ctx.audit(id ? "membership_plan.updated" : "membership_plan.created", "MembershipPlan", savedId, { name: data.name });

    // After the plan itself is saved, so a rollout that fails halfway cannot
    // leave the clinic with the old price on the plan and a new one at Stripe.
    let priceRollout: RolloutResult | undefined;
    if (moveExisting) {
      priceRollout = await rolloutPlanPrice({
        tenantId: merchantId,
        planId: savedId,
        oldPriceCents,
        newPriceCents: values.priceCents,
        reason: `Price changed from ${(oldPriceCents / 100).toFixed(2)} to ${(values.priceCents / 100).toFixed(2)}`,
        staffProfileId: ctx.user.staffProfileId ?? null,
      });
      await ctx.audit("membership_plan.price_rollout", "MembershipPlan", savedId, {
        oldPriceCents,
        newPriceCents: values.priceCents,
        ...priceRollout,
      });
    } else if (priceChanged) {
      await ctx.audit("membership_plan.price_changed", "MembershipPlan", savedId, {
        oldPriceCents,
        newPriceCents: values.priceCents,
        appliesTo: "new members only",
      });
    }

    await revalidateMerchant(merchantId);
    return { id: savedId, ...(priceRollout ? { priceRollout } : {}) };
  });
}

// ---------------------------------------------------------------------------
// Rewards
// ---------------------------------------------------------------------------

const rewardSchema = z
  .object({
    name: name(),
    description: longText,
    pointsCost: int("a points cost", 1, 10_000_000),
    rewardType: z.enum(["DISCOUNT_PERCENT", "DISCOUNT_AMOUNT", "FREE_SERVICE", "FREE_PRODUCT"], {
      errorMap: () => ({ message: "Choose a reward type" }),
    }),
    discountPercent: optionalInt("a percentage", 1, 100),
    discountAmountCents: money("an amount").optional(),
    serviceId: z.string().optional(),
    productId: z.string().optional(),
    active: z.boolean(),
  }).strict()
  .superRefine((r, ctx) => {
    if (r.rewardType === "DISCOUNT_PERCENT" && !r.discountPercent)
      ctx.addIssue({ code: "custom", path: ["discountPercent"], message: "Enter a percentage" });
    if (r.rewardType === "DISCOUNT_AMOUNT" && !r.discountAmountCents)
      ctx.addIssue({ code: "custom", path: ["discountAmount"], message: "Enter an amount" });
    if (r.rewardType === "FREE_SERVICE" && !r.serviceId) ctx.addIssue({ code: "custom", path: ["serviceId"], message: "Choose a treatment" });
    if (r.rewardType === "FREE_PRODUCT" && !r.productId) ctx.addIssue({ code: "custom", path: ["productId"], message: "Choose a product" });
  });

export async function saveRewardAction(merchantId: string, id: string | null, fd: FormData): Promise<ActionResult<{ id: string }>> {
  if (!validArgs(args([arg.id, arg.id.nullable(), arg.formData]), [merchantId, id, fd])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS.reward);
    const data = rewardSchema.parse({
      name: formText(fd, "name"),
      description: formText(fd, "description"),
      pointsCost: formText(fd, "pointsCost"),
      rewardType: formText(fd, "rewardType"),
      discountPercent: formText(fd, "discountPercent"),
      discountAmountCents: formText(fd, "discountAmount"),
      serviceId: formText(fd, "serviceId"),
      productId: formText(fd, "productId"),
      active: formBool(fd, "active"),
    });

    // Keep only the fields for the chosen type; linked items must be this clinic's.
    const values = {
      name: data.name,
      description: data.description ?? null,
      pointsCost: data.pointsCost,
      rewardType: data.rewardType,
      active: data.active,
      discountPercent: data.rewardType === "DISCOUNT_PERCENT" ? (data.discountPercent ?? null) : null,
      discountAmountCents: data.rewardType === "DISCOUNT_AMOUNT" ? (data.discountAmountCents ?? null) : null,
      serviceId: data.rewardType === "FREE_SERVICE" ? (data.serviceId ?? null) : null,
      productId: data.rewardType === "FREE_PRODUCT" ? (data.productId ?? null) : null,
    };
    if (values.serviceId && !(await ctx.db.service.findFirst({ where: { id: values.serviceId } })))
      throw fieldError("serviceId", "Choose a treatment");
    if (values.productId && !(await ctx.db.product.findFirst({ where: { id: values.productId } })))
      throw fieldError("productId", "Choose a product");

    let savedId: string;
    if (id) {
      assertFound(await ctx.db.loyaltyReward.findFirst({ where: { id } }));
      await ctx.db.loyaltyReward.updateMany({ where: { id, tenantId: merchantId }, data: values });
      savedId = id;
    } else {
      // A clinic that never configured loyalty still gets a programme to hang rewards on.
      const programme =
        (await ctx.db.loyaltyProgramme.findFirst({ where: {} })) ?? (await ctx.db.loyaltyProgramme.create({ data: {} as never }));
      savedId = (await ctx.db.loyaltyReward.create({ data: { ...values, loyaltyProgrammeId: programme.id } as never })).id;
    }
    await ctx.audit(id ? "reward.updated" : "reward.created", "LoyaltyReward", savedId, { name: data.name });
    await revalidateMerchant(merchantId);
    return { id: savedId };
  });
}

// ---------------------------------------------------------------------------
// Visibility and archiving, for every kind
// ---------------------------------------------------------------------------

/** Shows or hides an item in the client app without deleting anything. */
export async function setItemActiveAction(merchantId: string, kind: ItemKind, id: string, active: boolean): Promise<ActionResult> {
  if (!validArgs(args([arg.id, itemKind, arg.id, arg.bool]), [merchantId, kind, id, active])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS[kind]);
    const where = { id, tenantId: merchantId };
    const data = { active };
    let count: number;
    switch (kind) {
      case "service":
        ({ count } = await ctx.db.service.updateMany({ where, data }));
        break;
      case "product":
        ({ count } = await ctx.db.product.updateMany({ where, data }));
        break;
      case "package":
        ({ count } = await ctx.db.package.updateMany({ where, data }));
        break;
      case "promotion":
        ({ count } = await ctx.db.promotion.updateMany({ where, data }));
        break;
      case "membershipPlan":
        ({ count } = await ctx.db.membershipPlan.updateMany({ where, data }));
        break;
      case "reward":
        ({ count } = await ctx.db.loyaltyReward.updateMany({ where, data }));
        break;
      case "campaign":
        throw new ActionError("Campaigns are sent or deleted, not hidden.");
    }
    if (count === 0) throw new ActionError("That item no longer exists.");
    await ctx.audit(`${kind}.${active ? "shown" : "hidden"}`, kind, id);
    await revalidateMerchant(merchantId);
    return {};
  });
}

/**
 * What an offer is tangled up in. Orders and campaigns both point at a
 * promotion with a nullable column, so the database would happily delete it
 * and leave an order showing a discount from nothing — see
 * lib/promotion-usage.ts.
 */
async function promotionUsage(db: TenantDb, promotionId: string): Promise<PromotionUsage> {
  const [orders, redemptions, campaigns] = await Promise.all([
    db.order.count({ where: { promotionId } }),
    db.promotionRedemption.count({ where: { promotionId } }),
    db.notificationCampaign.count({ where: { promotionId } }),
  ]);
  return { orders, redemptions, campaigns };
}

/**
 * Removes an item from App Builder and the client app. History that points at
 * it — past orders, redemptions, memberships — is kept, so anything that may
 * be referenced is archived rather than deleted.
 *
 * Says which of the two happened, so the clinic is never left wondering why
 * the thing it deleted is still on the list.
 */
export async function archiveItemAction(
  merchantId: string,
  kind: ItemKind,
  id: string,
): Promise<ActionResult<{ hidden: boolean; usage: PromotionUsage }>> {
  if (!validArgs(args([arg.id, itemKind, arg.id]), [merchantId, kind, id])) return { error: INVALID_REQUEST };
  return runAction(async () => {
    const ctx = await requireMerchantAction(merchantId, NEEDS[kind]);
    const archived = { active: false, archivedAt: new Date() };
    const where = { id, tenantId: merchantId };
    let count = 0;
    // Only an offer can come back as "hidden instead"; everything else is
    // either deleted or archived by its own fixed rule.
    let hidden = false;
    let usage: PromotionUsage = NO_USAGE;
    switch (kind) {
      case "service":
        ({ count } = await ctx.db.service.updateMany({ where, data: archived }));
        break;
      case "product":
        ({ count } = await ctx.db.product.updateMany({ where, data: archived }));
        break;
      case "package":
        ({ count } = await ctx.db.package.updateMany({ where, data: archived }));
        break;
      case "membershipPlan": {
        const members = await ctx.db.customerMembership.count({ where: { membershipPlanId: id, status: { in: [...LIVE_MEMBERSHIP] } } });
        if (members > 0) {
          throw new ActionError(
            `${members} client${members === 1 ? " is" : "s are"} still on this plan. Hide it instead, so no one new can join.`,
          );
        }
        ({ count } = await ctx.db.membershipPlan.updateMany({ where, data: archived }));
        break;
      }
      case "promotion": {
        usage = await promotionUsage(ctx.db, id);
        hidden = isPromotionUsed(usage);
        ({ count } = hidden
          ? await ctx.db.promotion.updateMany({ where, data: { active: false } })
          : await ctx.db.promotion.deleteMany({ where }));
        break;
      }
      case "reward":
        // Redemptions reference rewards in the loyalty ledger, so a reward is only ever hidden.
        ({ count } = await ctx.db.loyaltyReward.updateMany({ where, data: { active: false } }));
        break;
      case "campaign": {
        const campaign = await ctx.db.notificationCampaign.findFirst({ where });
        if (campaign && campaign.status !== "DRAFT" && campaign.status !== "SCHEDULED") {
          throw new ActionError("A sent campaign stays in the history.");
        }
        ({ count } = await ctx.db.notificationCampaign.deleteMany({ where }));
        break;
      }
    }
    if (count === 0) throw new ActionError("That item no longer exists.");
    await ctx.audit(`${kind}.${hidden ? "hidden" : "archived"}`, kind, id, hidden ? { ...usage } : undefined);
    await revalidateMerchant(merchantId);
    return { hidden, usage };
  });
}
