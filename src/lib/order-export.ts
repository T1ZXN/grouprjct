/**
 * N2 Wheels — ORDER EXPORT: paid Stripe Checkout Session → 12-column supplier CSV.
 *
 * PURE MODULE (no I/O, no env, no secrets). Everything here is a plain function
 * of its arguments so the whole mapping is unit-tested (scripts/order-export.test.ts).
 *
 * The CSV shape is fixed by the supplier's own template — see
 * docs/supplier-order-csv-spec.md (12 columns, exact header row, one row per
 * order line). The order data comes from the Stripe Checkout Session the
 * checkout endpoint created (metadata.order_id + metadata.basket), and the
 * product data comes from public.products (specs.supplierId = the SUPPLIER's
 * item code; specs.feed.tradePriceGbp = the ex-VAT trade cost to us).
 *
 * HONESTY: a value we do not know is left blank (never invented) and a warning
 * is recorded on the order so /admin can show it before the CSV is sent.
 */
import { parseBasketItems } from "~/lib/checkout-session";
import type { BasketItemInput } from "~/lib/checkout-session";
import { DEFAULT_PRICING_SETTINGS, round2 } from "~/lib/pricing";
import type { PricingSettings } from "~/lib/pricing";

/** Our account number with the supplier (from the supplier's own template). */
export const SUPPLIER_ACCOUNT_NUMBER = "N2W457";

/** The exact header row of the supplier CSV (12 columns, order matters). */
export const SUPPLIER_CSV_HEADER =
  "External Reference,Sale Date,Sales Notes,Purchase Order Number,Customer Account Number,Vehicle VRM,Item Type,Item Code,Item Description,Item Quantity,Item Unit Cost,Item Source Supplier Account Number";

/** Our order reference prefix (matches the checkout's metadata.order_id). */
export const ORDER_REF_PREFIX = "N2W-";
export const PURCHASE_ORDER_PREFIX = "N2W-PO-";

/** Order lifecycle stored in public.orders.status. */
export type OrderStatus = "paid" | "exported" | "delivered";

/** The slice of a public.products row the supplier CSV needs. */
export interface OrderExportProduct {
  id: string;
  category: string;
  name: string;
  brand?: string;
  /** Retail price incl. VAT (GBP) — public.products.price_gbp. */
  priceIncVat: number;
  /** The SUPPLIER's item code — public.products.specs.supplierId (not our id). */
  supplierId?: string;
  /** The supplier's own trade price, ex VAT — specs.feed.tradePriceGbp. */
  feedTradePriceGbp?: number;
  /** The supplier's published retail price, ex VAT — specs.feed.retailExVatGbp. */
  feedRetailExVatGbp?: number;
}

/** The parts of a Stripe Checkout Session the export reads. */
export interface PaidSessionLike {
  id: string;
  /** Session creation time (unix seconds). */
  created?: number | null;
  amount_total?: number | null;
  currency?: string | null;
  status?: string | null;
  payment_status?: string | null;
  customer_details?: { email?: string | null; name?: string | null } | null;
  metadata?: Record<string, string> | null;
}

/** One persisted order (a row of public.orders). */
export interface OrderRecord {
  order_id: string;
  session_id: string;
  amount_total: number;
  currency: string;
  basket: BasketItemInput[];
  customer_email: string | null;
  customer_name: string | null;
  status: OrderStatus;
  supplier_csv: string | null;
  csv_filename: string | null;
  warnings: string[];
  exported_at: string | null;
  delivered_at: string | null;
  created_at: string;
}

/** Where a unit cost figure came from (recorded so /admin can flag derived ones). */
export type UnitCostSource = "feed_trade" | "feed_retail_ex_vat" | "retail_inc_vat" | "missing";

export interface UnitCost {
  /** Ex-VAT cost to us in GBP, or null when nothing could be derived. */
  value: number | null;
  source: UnitCostSource;
}

/* ── CSV primitives ───────────────────────────────────────────────────────── */

/**
 * RFC-4180 field escaping: wrap in double quotes when the value holds a comma,
 * quote or line break; double any internal quote. Numbers and clean strings go
 * through untouched (the supplier's own sample rows look like that).
 */
export function csvField(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Join one CSV row. */
export function csvRow(fields: (string | number | null | undefined)[]): string {
  return fields.map(csvField).join(",");
}

/** A file-name-safe version of an order reference. */
export function safeRef(ref: string): string {
  return ref.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "order";
}

/** `test-order-<ref>.csv` for test drops, `order-<ref>.csv` for real orders. */
export function supplierCsvFilename(orderId: string, isTest: boolean): string {
  return `${isTest ? "test-order" : "order"}-${safeRef(orderId)}.csv`;
}

/* ── Session → order fields ───────────────────────────────────────────────── */

/** Order reference: metadata.order_id, else a stable `N2W-<date>-<session tail>`. */
export function orderIdFromSession(session: PaidSessionLike): string {
  const meta = session.metadata ?? {};
  const fromMeta = typeof meta.order_id === "string" ? meta.order_id.trim() : "";
  if (fromMeta !== "") return fromMeta;
  const created =
    typeof session.created === "number" && Number.isFinite(session.created) && session.created > 0
      ? new Date(session.created * 1000)
      : new Date(0);
  const date = created.toISOString().slice(0, 10).replace(/-/g, "");
  const tail = session.id.replace(/[^A-Za-z0-9]/g, "").slice(-6).toUpperCase() || "ORDER";
  return `${ORDER_REF_PREFIX}${date}-${tail}`;
}

/** Our purchase-order reference derived from the order reference. */
export function purchaseOrderNumber(orderId: string): string {
  const ref = orderId.startsWith(ORDER_REF_PREFIX)
    ? orderId.slice(ORDER_REF_PREFIX.length)
    : orderId;
  return `${PURCHASE_ORDER_PREFIX}${ref}`;
}

/** Sale date `YYYY-MM-DD` (UTC) from the session's creation time. */
export function saleDateFromSession(session: PaidSessionLike, now: Date = new Date()): string {
  const seconds =
    typeof session.created === "number" && Number.isFinite(session.created) && session.created > 0
      ? session.created
      : Math.floor(now.getTime() / 1000);
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/** True when the session was flagged as a TEST drop (metadata.test / N2W-TEST ref). */
export function isTestSession(session: PaidSessionLike): boolean {
  const meta = session.metadata ?? {};
  if (String(meta.test ?? "").trim().toLowerCase() === "true") return true;
  if (String(meta.source ?? "").trim().toLowerCase() === "test") return true;
  const ref = String(meta.order_id ?? "").trim().toUpperCase();
  return ref.startsWith("N2W-TEST");
}

/** The basket stored in metadata.basket (validated); [] when absent/unreadable. */
export function basketFromSession(session: PaidSessionLike): BasketItemInput[] {
  const meta = session.metadata ?? {};
  const raw = meta.basket;
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const parsed = parseBasketItems(raw);
  return parsed.ok ? parsed.items : [];
}

/** ISO timestamp of the session's creation (falls back to `now`). */
export function createdAtFromSession(session: PaidSessionLike, now: Date = new Date()): string {
  const seconds =
    typeof session.created === "number" && Number.isFinite(session.created) && session.created > 0
      ? session.created
      : Math.floor(now.getTime() / 1000);
  return new Date(seconds * 1000).toISOString();
}

/* ── Product lookups ──────────────────────────────────────────────────────── */

/** Find the catalogue row for a basket item (category narrows the match). */
export function findExportProduct(
  item: BasketItemInput,
  products: OrderExportProduct[],
): OrderExportProduct | undefined {
  if (item.category) {
    const exact = products.find((p) => p.id === item.productId && p.category === item.category);
    if (exact) return exact;
  }
  return products.find((p) => p.id === item.productId);
}

/** Supplier item type for a product category (real vocabulary pending confirmation). */
export function itemTypeFor(category: string | undefined): string {
  switch (category) {
    case "wheels":
    case "packages":
      return "WHEEL";
    case "tyres":
      return "TYRE";
    case "accessories":
      return "ACCESSORY";
    default:
      return "";
  }
}

/**
 * Ex-VAT cost to us for one unit. The supplier's own trade price is used when
 * the feed published one; otherwise it is the INVERSE of the owner's pricing
 * rule (retail inc VAT = trade × tradeMarginMultiplier × (1 + VAT)) — so a
 * feed that only publishes RRP still yields a cost consistent with our own
 * margin, flagged in `source` so /admin can see it was derived.
 */
export function resolveUnitCostExVat(
  product: OrderExportProduct,
  settings: PricingSettings = DEFAULT_PRICING_SETTINGS,
): UnitCost {
  const trade = product.feedTradePriceGbp;
  if (typeof trade === "number" && Number.isFinite(trade) && trade > 0) {
    return { value: round2(trade), source: "feed_trade" };
  }
  const mult = settings.tradeMarginMultiplier > 0 ? settings.tradeMarginMultiplier : 1;
  const retailEx = product.feedRetailExVatGbp;
  if (typeof retailEx === "number" && Number.isFinite(retailEx) && retailEx > 0) {
    return { value: round2(retailEx / mult), source: "feed_retail_ex_vat" };
  }
  const retailInc = product.priceIncVat;
  if (typeof retailInc === "number" && Number.isFinite(retailInc) && retailInc > 0) {
    const exVat = retailInc / (1 + settings.vatRate);
    return { value: round2(exVat / mult), source: "retail_inc_vat" };
  }
  return { value: null, source: "missing" };
}

/* ── CSV build ────────────────────────────────────────────────────────────── */

export interface SupplierCsvResult {
  /** The full CSV text (header row + one row per order line). */
  csv: string;
  /** Anything the owner should check before sending the CSV to the supplier. */
  warnings: string[];
}

/**
 * Build the 12-column supplier CSV for one order from its basket + the
 * catalogue rows. One row per basket line (the delivery lines Stripe charged
 * are OUR charges, not supplier items, so they never appear here).
 */
export function buildSupplierCsv(
  order: Pick<
    OrderRecord,
    "order_id" | "session_id" | "basket" | "created_at" | "customer_email" | "customer_name"
  > & { is_test?: boolean; vehicle_vrm?: string | null },
  products: OrderExportProduct[],
  settings: PricingSettings = DEFAULT_PRICING_SETTINGS,
): SupplierCsvResult {
  const warnings: string[] = [];
  const addWarning = (text: string) => {
    if (!warnings.includes(text)) warnings.push(text);
  };
  const isTest = order.is_test === true;
  const saleDate = order.created_at.slice(0, 10);
  const po = purchaseOrderNumber(order.order_id);

  const notesParts: string[] = [];
  if (isTest) notesParts.push("TEST ORDER — DO NOT PICK/SHIP.");
  notesParts.push(
    `Website order ${order.order_id} — paid online at n2wheels.co.uk (Stripe Checkout ${order.session_id}).`,
  );
  const salesNotes = notesParts.join(" ");

  const rows: string[] = [SUPPLIER_CSV_HEADER];

  for (const item of order.basket) {
    const product = findExportProduct(item, products);
    const qty = Math.max(1, Math.floor(item.qty));
    let description = product?.name ?? item.productId;
    if (product?.brand && !description.toLowerCase().startsWith(product.brand.toLowerCase())) {
      description = `${product.brand} ${description}`;
    }
    let itemCode = product?.supplierId?.trim() ?? "";
    let unitCost: string = "";
    let itemType = isTest ? "TEST" : itemTypeFor(product?.category ?? item.category);

    if (!product) {
      addWarning(
        `"${item.productId}" is not in the products table — its supplier item code and unit cost are blank. Fill them in before sending this CSV.`,
      );
    } else {
      if (itemCode === "") {
        addWarning(`No supplier item code for "${description}" (${product.id}) — Item Code is blank.`);
      }
      const cost = resolveUnitCostExVat(product, settings);
      if (cost.value === null) {
        addWarning(`No unit cost could be resolved for "${description}" (${product.id}) — Item Unit Cost is blank.`);
      } else {
        unitCost = cost.value.toFixed(2);
        if (cost.source !== "feed_trade") {
          addWarning(
            `Unit cost for "${description}" was derived from its retail price (£${unitCost} ex VAT = retail ÷ margin) — the feed gave no trade price. Confirm with the supplier.`,
          );
        }
      }
    }
    if (itemType === "") {
      addWarning(`No supplier item type known for "${description}" — Item Type is blank.`);
    }

    rows.push(
      csvRow([
        order.order_id,
        saleDate,
        salesNotes,
        po,
        SUPPLIER_ACCOUNT_NUMBER,
        order.vehicle_vrm ?? "",
        itemType,
        itemCode,
        description,
        qty,
        unitCost,
        "",
      ]),
    );
  }

  if (order.basket.length === 0) {
    addWarning(
      "The session carried no basket metadata — the supplier CSV could not be built. Add the order lines by hand before sending it.",
    );
  }

  return { csv: rows.join("\n") + "\n", warnings };
}

/* ── Session → OrderRecord ────────────────────────────────────────────────── */

export interface OrderFromSessionOptions {
  products: OrderExportProduct[];
  settings?: PricingSettings;
  now?: Date;
}

/**
 * Turn one PAID Stripe Checkout Session into the order row we persist and the
 * supplier CSV built from it. The CSV is left null when the session carried no
 * usable basket (the order is still captured — nothing paid is ever dropped).
 */
export function orderFromSession(
  session: PaidSessionLike,
  options: OrderFromSessionOptions,
): OrderRecord {
  const now = options.now ?? new Date();
  const settings = options.settings ?? DEFAULT_PRICING_SETTINGS;
  const orderId = orderIdFromSession(session);
  const basket = basketFromSession(session);
  const isTest = isTestSession(session);
  const meta = session.metadata ?? {};
  // UK plates are matched without spaces (SA15VPR); metadata.vrm is optional.
  const vrm = typeof meta.vrm === "string" ? meta.vrm.replace(/\s+/g, "").toUpperCase() : "";
  const amount =
    typeof session.amount_total === "number" && Number.isFinite(session.amount_total)
      ? Math.round(session.amount_total)
      : 0;
  const currency =
    typeof session.currency === "string" && session.currency.trim() !== ""
      ? session.currency.trim().toLowerCase()
      : "gbp";
  const email =
    typeof session.customer_details?.email === "string" &&
    session.customer_details.email.trim() !== ""
      ? session.customer_details.email.trim()
      : null;
  const name =
    typeof session.customer_details?.name === "string" &&
    session.customer_details.name.trim() !== ""
      ? session.customer_details.name.trim()
      : null;
  const createdAt = createdAtFromSession(session, now);

  let csv: string | null = null;
  let filename: string | null = null;
  let warnings: string[] = [];
  if (basket.length > 0) {
    const built = buildSupplierCsv(
      {
        order_id: orderId,
        session_id: session.id,
        basket,
        created_at: createdAt,
        customer_email: email,
        customer_name: name,
        is_test: isTest,
        vehicle_vrm: vrm !== "" ? vrm : null,
      },
      options.products,
      settings,
    );
    csv = built.csv;
    filename = supplierCsvFilename(orderId, isTest);
    warnings = built.warnings;
  } else {
    warnings = [
      "The session carried no basket metadata — the supplier CSV could not be built. Add the order lines by hand before sending it.",
    ];
  }

  return {
    order_id: orderId,
    session_id: session.id,
    amount_total: amount,
    currency,
    basket,
    customer_email: email,
    customer_name: name,
    status: csv !== null ? "exported" : "paid",
    supplier_csv: csv,
    csv_filename: filename,
    warnings,
    exported_at: csv !== null ? now.toISOString() : null,
    delivered_at: null,
    created_at: createdAt,
  };
}
