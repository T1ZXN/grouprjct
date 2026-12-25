/**
 * N2 Wheels — CHECKOUT v2: exact-amount Stripe Checkout Session maths.
 *
 * PURE MODULE (no I/O, no env, no secrets). Everything the checkout endpoint
 * charges is derived here from the basket the customer built and the product
 * rows the server reads for itself:
 *
 *   • the basket body is ONLY `[{ productId, qty }]` — the client never sends a
 *     price, so the amount charged can never come from a tampered browser;
 *   • every unit price is the product's own retail price INC. VAT (GBP),
 *     converted to pence (Stripe's unit_amount is the smallest currency unit);
 *   • delivery lines come from the SAME pricing settings the basket page quotes
 *     (src/lib/pricing.ts + src/lib/basket.ts): £20 per wheel unit (a package
 *     counts as its 4 wheels), plus the flat per-order tyre / accessory rates
 *     when those categories are in the basket — so the total the customer read
 *     on /basket and /checkout is exactly `amount_total` of the session;
 *   • metadata carries the order reference (`N2W-<UTC timestamp>`), the basket
 *     and `source: web`.
 *
 * The Stripe API payload is built here as a plain object and serialised to
 * Stripe's form-encoded wire format by `toStripeForm` — no Stripe SDK, so the
 * whole thing is unit-tested with a stubbed client (scripts/checkout-session.test.ts).
 */
import {
  getPricingSettings,
  shippingForCategory,
  wheelShippingPerUnit,
} from "~/lib/pricing";
import type { PricingSettings } from "~/lib/pricing";

/** Currency of every amount in a session (GBP, pence). */
export const CHECKOUT_CURRENCY = "gbp";

/** The public site origin (canonical host, see export-netlify.ts). */
export const SITE_BASE_URL = "https://n2wheels.co.uk";

/** Where Stripe sends the customer after a successful payment. */
export const THANKS_PATH = "/order/thanks/";
/** Where Stripe sends the customer when they cancel — back to the basket. */
export const BASKET_PATH = "/basket/";

/**
 * `success_url` for the Checkout Session. Stripe substitutes the literal
 * `{CHECKOUT_SESSION_ID}` placeholder with the created session's id; the
 * trailing slash matches the site's canonical (trailingSlash: "always") URLs.
 */
export const CHECKOUT_SUCCESS_URL = `${SITE_BASE_URL}${THANKS_PATH}?session_id={CHECKOUT_SESSION_ID}`;
/** `cancel_url` — the basket, so a cancelled payment never dead-ends. */
export const CHECKOUT_CANCEL_URL = `${SITE_BASE_URL}${BASKET_PATH}`;
/** Fixed metadata marker: this order came from the website checkout. */
export const CHECKOUT_SOURCE = "web";

/** Sanity bounds mirroring src/lib/basket.ts (a corrupted body is refused). */
export const MAX_CHECKOUT_ITEMS = 40;
export const MAX_CHECKOUT_QTY = 99;

/** One item as POSTed by the basket: the product id + quantity, never a price. */
export interface BasketItemInput {
  productId: string;
  qty: number;
  /** Optional basket category — only used to disambiguate a product id. */
  category?: string;
}

/** The slice of a product row the server needs to price a line. */
export interface CatalogueItem {
  id: string;
  category: string;
  name: string;
  brand?: string;
  /** Retail price INCLUDING VAT in GBP (the price the customer was shown). */
  priceIncVat: number;
}

/** One Stripe Checkout line item (amounts in pence). */
export interface SessionLineItem {
  name: string;
  unitAmountPence: number;
  quantity: number;
  currency: string;
}

/** The Checkout Session create payload (plain object; see toStripeForm). */
export interface StripeSessionParams {
  mode: "payment";
  line_items: SessionLineItem[];
  automatic_tax: { enabled: false };
  billing_address_collection: "required";
  shipping_address_collection: { allowed_countries: string[] };
  success_url: string;
  cancel_url: string;
  metadata: { order_id: string; basket: string; source: string };
}

/** Result of turning the request body into validated basket items. */
export type ParsedBasket =
  | { ok: true; items: BasketItemInput[] }
  | { ok: false; error: "empty_basket" | "invalid_body" };

function toIntInRange(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const whole = Math.floor(value);
  if (whole < min) return null;
  return whole > max ? max : whole;
}

/**
 * Parse and validate the POSTed body `[{ productId, qty }]`.
 * Duplicate product ids are merged (quantity summed, clamped) so the same
 * product can never be charged twice as two lines. Any malformed item refuses
 * the whole body — this is our own client's payload, so a bad one is a bug, not
 * something to guess around.
 */
export function parseBasketItems(raw: unknown): ParsedBasket {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, error: "invalid_body" };
    }
  }
  if (!Array.isArray(value)) return { ok: false, error: "invalid_body" };
  if (value.length === 0) return { ok: false, error: "empty_basket" };
  if (value.length > MAX_CHECKOUT_ITEMS) return { ok: false, error: "invalid_body" };
  const merged = new Map<string, BasketItemInput>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "invalid_body" };
    const r = entry as Record<string, unknown>;
    const productId = typeof r.productId === "string" ? r.productId.trim() : "";
    if (productId === "") return { ok: false, error: "invalid_body" };
    const qty = toIntInRange(r.qty, 1, MAX_CHECKOUT_QTY);
    if (qty === null) return { ok: false, error: "invalid_body" };
    const category =
      typeof r.category === "string" && r.category.trim() !== ""
        ? r.category.trim()
        : undefined;
    const existing = merged.get(productId);
    if (existing) {
      existing.qty = Math.min(MAX_CHECKOUT_QTY, existing.qty + qty);
      continue;
    }
    merged.set(productId, {
      productId,
      qty,
      ...(category ? { category } : {}),
    });
  }
  if (merged.size === 0) return { ok: false, error: "empty_basket" };
  return { ok: true, items: [...merged.values()] };
}

/** Find the catalogue row for a basket item (category narrows the match). */
export function findCatalogueItem(
  item: BasketItemInput,
  catalogue: CatalogueItem[],
): CatalogueItem | undefined {
  if (item.category) {
    const exact = catalogue.find(
      (p) => p.id === item.productId && p.category === item.category,
    );
    if (exact) return exact;
  }
  return catalogue.find((p) => p.id === item.productId);
}

/** Retail price in pence (Stripe unit_amount) from a GBP inc-VAT price. */
export function penceFromGbp(amountGbp: number): number {
  return Math.round(amountGbp * 100);
}

/** Display name of a product line (brand + name when a brand exists). */
export function lineNameFor(item: CatalogueItem): string {
  const brand = (item.brand ?? "").trim();
  const name = item.name.trim() || item.id;
  return brand !== "" && !name.toLowerCase().startsWith(brand.toLowerCase())
    ? `${brand} ${name}`
    : name;
}

/** Resolved goods lines + the categories present (for delivery). */
export interface ResolvedBasket {
  lines: SessionLineItem[];
  items: BasketItemInput[];
  resolved: { item: BasketItemInput; product: CatalogueItem }[];
  categories: Set<string>;
  wheelUnits: number;
}

export type ResolveResult =
  | { ok: true; value: ResolvedBasket }
  | { ok: false; error: "unknown_product"; productId: string };

/**
 * Resolve every basket item against the catalogue the SERVER loaded. A product
 * the catalogue doesn't know (or one with no usable price) refuses the whole
 * request — the endpoint never invents a price.
 */
export function resolveBasket(
  items: BasketItemInput[],
  catalogue: CatalogueItem[],
): ResolveResult {
  const lines: SessionLineItem[] = [];
  const resolved: { item: BasketItemInput; product: CatalogueItem }[] = [];
  const categories = new Set<string>();
  let wheelUnits = 0;
  for (const item of items) {
    const product = findCatalogueItem(item, catalogue);
    if (!product) return { ok: false, error: "unknown_product", productId: item.productId };
    const unitAmountPence = penceFromGbp(product.priceIncVat);
    if (!Number.isFinite(product.priceIncVat) || unitAmountPence <= 0) {
      return { ok: false, error: "unknown_product", productId: item.productId };
    }
    lines.push({
      name: lineNameFor(product),
      unitAmountPence,
      quantity: item.qty,
      currency: CHECKOUT_CURRENCY,
    });
    resolved.push({ item, product });
    categories.add(product.category);
    if (product.category === "wheels") wheelUnits += item.qty;
    if (product.category === "packages") wheelUnits += 4 * item.qty;
  }
  return {
    ok: true,
    value: { lines, items, resolved, categories, wheelUnits },
  };
}

/**
 * Delivery line items, from the SAME settings the basket quotes:
 *   • wheels/packages → the settings' per-wheel rate × wheel units (£20/wheel,
 *     a package counting as its 4 wheels), as ONE line item;
 *   • tyres / accessories → the settings' flat per-order rate when present.
 * Returns [] when the basket has no shippable lines.
 */
export function buildShippingLines(
  categories: Set<string>,
  wheelUnits: number,
  settings: PricingSettings = getPricingSettings(),
): SessionLineItem[] {
  const out: SessionLineItem[] = [];
  if (wheelUnits > 0) {
    const perWheel = wheelShippingPerUnit(settings);
    const unitAmountPence = penceFromGbp(perWheel);
    if (unitAmountPence > 0) {
      out.push({
        name: `Wheel delivery — £${perWheel.toFixed(2)} per wheel`,
        unitAmountPence,
        quantity: wheelUnits,
        currency: CHECKOUT_CURRENCY,
      });
    }
  }
  if (categories.has("tyres")) {
    const amount = shippingForCategory("tyres", settings);
    const unitAmountPence = penceFromGbp(amount);
    if (unitAmountPence > 0) {
      out.push({
        name: "Tyre delivery",
        unitAmountPence,
        quantity: 1,
        currency: CHECKOUT_CURRENCY,
      });
    }
  }
  if (categories.has("accessories")) {
    const amount = shippingForCategory("accessories", settings);
    const unitAmountPence = penceFromGbp(amount);
    if (unitAmountPence > 0) {
      out.push({
        name: "Accessory delivery",
        unitAmountPence,
        quantity: 1,
        currency: CHECKOUT_CURRENCY,
      });
    }
  }
  return out;
}

/** Total in pence of a list of line items. */
export function linesTotalPence(lines: SessionLineItem[]): number {
  return lines.reduce((sum, l) => sum + l.unitAmountPence * l.quantity, 0);
}

/**
 * Order reference: `N2W-<UTC timestamp>` — e.g. N2W-20261225T153000Z. Compact
 * ISO-8601 basic format so it is stable, sortable and safe in Stripe metadata.
 */
export function buildOrderId(now: Date = new Date()): string {
  const iso = now.toISOString(); // 2026-12-25T15:30:00.000Z
  const compact = iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `N2W-${compact}`;
}

export interface BuiltSession {
  params: StripeSessionParams;
  lines: SessionLineItem[];
  totalPence: number;
  orderId: string;
}

export type BuildSessionResult =
  | { ok: true; value: BuiltSession }
  | { ok: false; error: "unknown_product"; productId: string };

export interface BuildSessionOptions {
  items: BasketItemInput[];
  catalogue: CatalogueItem[];
  orderId: string;
  settings?: PricingSettings;
  successUrl?: string;
  cancelUrl?: string;
}

/**
 * Build the full Stripe Checkout Session create payload: goods lines + delivery
 * lines + the fixed session settings (mode payment, automatic tax OFF, billing
 * address + email + GB shipping address collected, success/cancel URLs and the
 * order metadata).
 */
export function buildSessionParams(opts: BuildSessionOptions): BuildSessionResult {
  const settings = opts.settings ?? getPricingSettings();
  const resolved = resolveBasket(opts.items, opts.catalogue);
  if (!resolved.ok) return resolved;
  const { lines, categories, wheelUnits } = resolved.value;
  const shipping = buildShippingLines(categories, wheelUnits, settings);
  const allLines = [...lines, ...shipping];
  const totalPence = linesTotalPence(allLines);
  const params: StripeSessionParams = {
    mode: "payment",
    line_items: allLines,
    automatic_tax: { enabled: false },
    billing_address_collection: "required",
    shipping_address_collection: { allowed_countries: ["GB"] },
    success_url: opts.successUrl ?? CHECKOUT_SUCCESS_URL,
    cancel_url: opts.cancelUrl ?? CHECKOUT_CANCEL_URL,
    metadata: {
      order_id: opts.orderId,
      basket: JSON.stringify(opts.items),
      source: CHECKOUT_SOURCE,
    },
  };
  return {
    ok: true,
    value: { params, lines: allLines, totalPence, orderId: opts.orderId },
  };
}

/**
 * Serialise the session params into Stripe's form-encoded wire format
 * (`line_items[0][price_data][currency]=gbp&…`). Pure, so the exact bytes the
 * endpoint sends are asserted in tests.
 */
export function toStripeForm(params: StripeSessionParams): string {
  const form = new URLSearchParams();
  form.set("mode", params.mode);
  params.line_items.forEach((line, i) => {
    const prefix = `line_items[${i}]`;
    form.set(`${prefix}[price_data][currency]`, line.currency);
    form.set(`${prefix}[price_data][product_data][name]`, line.name);
    form.set(`${prefix}[price_data][unit_amount]`, String(line.unitAmountPence));
    form.set(`${prefix}[quantity]`, String(line.quantity));
  });
  form.set("automatic_tax[enabled]", params.automatic_tax.enabled ? "true" : "false");
  form.set("billing_address_collection", params.billing_address_collection);
  params.shipping_address_collection.allowed_countries.forEach((c, i) => {
    form.set(`shipping_address_collection[allowed_countries][${i}]`, c);
  });
  form.set("success_url", params.success_url);
  form.set("cancel_url", params.cancel_url);
  form.set("metadata[order_id]", params.metadata.order_id);
  form.set("metadata[basket]", params.metadata.basket);
  form.set("metadata[source]", params.metadata.source);
  return form.toString();
}
