/**
 * N2 Wheels — ORDER EXPORT: the Supabase side (server-only, service-role key).
 *
 * Plain `fetch` against Supabase's REST API (no supabase-js) so the SAME code
 * runs inside the bundled Netlify functions (the scheduled poll + the /admin
 * orders endpoint) and the dev-server route.
 *
 * SECURITY: this is the only module that reads `SUPABASE_SERVICE_ROLE_KEY`. It
 * never reaches the browser: the client bundle never imports this file (the
 * browser talks to /api/orders instead, which authenticates the admin first).
 * The key is read from the runtime environment on each call and is never
 * logged or returned.
 *
 * The `orders` table has RLS enabled with NO policies, so the anon key can read
 * nothing from it — only the service role (here) can.
 */
import type { EnvBag, FetchLike } from "~/lib/checkout-stripe-api";
import type { OrderExportProduct, OrderRecord, OrderStatus } from "~/lib/order-export";
import { round2 } from "~/lib/pricing";

/** Runtime env var holding the service-role key (Netlify function runtime). */
export const SUPABASE_SERVICE_ROLE_KEY_ENV = "SUPABASE_SERVICE_ROLE_KEY";

/** The table this module owns (created by scripts/orders.sql). */
export const ORDERS_TABLE = "orders";

/** Max rows read in one admin list call. */
export const ORDERS_LIST_LIMIT = 200;

export interface OrdersStoreConfig {
  url: string;
  serviceKey: string;
}

/** Read the Supabase URL + service-role key from an env bag (null when absent). */
export function readOrdersStoreConfig(env: EnvBag): OrdersStoreConfig | null {
  const url = (env.VITE_SUPABASE_URL ?? env.SUPABASE_URL ?? "").trim();
  const serviceKey = (env[SUPABASE_SERVICE_ROLE_KEY_ENV] ?? "").trim();
  if (url === "" || serviceKey === "") return null;
  return { url: url.replace(/\/+$/, ""), serviceKey };
}

/** The data operations the poll + admin endpoint need (stubbed in tests). */
export interface OrderExportStore {
  /** public.products rows the CSV needs (supplier code + trade cost). */
  loadProducts(): Promise<OrderExportProduct[]>;
  /** created_at of the newest stored order, or null when there are none. */
  lastOrderCreatedAt(): Promise<string | null>;
  /** Which of these Stripe session ids are already stored (idempotency). */
  existingSessionIds(sessionIds: string[]): Promise<Set<string>>;
  /** Insert one order; an already-stored session_id is ignored, not an error. */
  insertOrder(order: OrderRecord): Promise<{ inserted: boolean; error?: string }>;
  /** Newest-first list for /admin. */
  listOrders(): Promise<{ orders: OrderRecord[]; error?: string }>;
  /** Mark an order delivered to the supplier (or un-mark it). */
  setDelivered(orderId: string, delivered: boolean): Promise<{ ok: boolean; error?: string }>;
}

/* ── Row mapping ──────────────────────────────────────────────────────────── */

interface ProductRestRow {
  id?: unknown;
  category?: unknown;
  name?: unknown;
  brand?: unknown;
  price_gbp?: unknown;
  specs?: unknown;
}

function numOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function strOf(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** public.products row → the slice the supplier CSV needs. */
export function rowToExportProduct(row: ProductRestRow): OrderExportProduct | null {
  const id = strOf(row.id);
  const category = strOf(row.category);
  if (id === "" || category === "") return null;
  const specs =
    row.specs && typeof row.specs === "object" ? (row.specs as Record<string, unknown>) : {};
  const feed =
    specs.feed && typeof specs.feed === "object" ? (specs.feed as Record<string, unknown>) : {};
  const name = strOf(row.name) || id;
  const brand = strOf(row.brand);
  const priceIncVat = numOf(row.price_gbp) ?? 0;
  const supplierId = strOf(specs.supplierId);
  const feedTradePriceGbp = numOf(feed.tradePriceGbp);
  const feedRetailExVatGbp = numOf(feed.retailExVatGbp);
  return {
    id,
    category,
    name,
    ...(brand !== "" ? { brand } : {}),
    priceIncVat,
    ...(supplierId !== "" ? { supplierId } : {}),
    ...(feedTradePriceGbp !== undefined ? { feedTradePriceGbp } : {}),
    ...(feedRetailExVatGbp !== undefined ? { feedRetailExVatGbp } : {}),
  };
}

interface OrderRestRow {
  order_id?: unknown;
  session_id?: unknown;
  amount_total?: unknown;
  currency?: unknown;
  basket?: unknown;
  customer_email?: unknown;
  customer_name?: unknown;
  status?: unknown;
  supplier_csv?: unknown;
  csv_filename?: unknown;
  warnings?: unknown;
  exported_at?: unknown;
  delivered_at?: unknown;
  created_at?: unknown;
}

const STATUSES: OrderStatus[] = ["paid", "exported", "delivered"];

/** public.orders row → OrderRecord. */
export function rowToOrder(row: OrderRestRow): OrderRecord | null {
  const orderId = strOf(row.order_id);
  const sessionId = strOf(row.session_id);
  if (orderId === "" || sessionId === "") return null;
  const statusRaw = strOf(row.status);
  const status = (STATUSES as string[]).includes(statusRaw) ? (statusRaw as OrderStatus) : "paid";
  const basket = Array.isArray(row.basket) ? (row.basket as OrderRecord["basket"]) : [];
  const warnings = Array.isArray(row.warnings)
    ? row.warnings.filter((w): w is string => typeof w === "string")
    : [];
  const strOrNull = (v: unknown): string | null => (strOf(v) === "" ? null : strOf(v));
  return {
    order_id: orderId,
    session_id: sessionId,
    amount_total: numOf(row.amount_total) ?? 0,
    currency: strOf(row.currency) || "gbp",
    basket,
    customer_email: strOrNull(row.customer_email),
    customer_name: strOrNull(row.customer_name),
    status,
    supplier_csv: typeof row.supplier_csv === "string" ? row.supplier_csv : null,
    csv_filename: strOrNull(row.csv_filename),
    warnings,
    exported_at: strOrNull(row.exported_at),
    delivered_at: strOrNull(row.delivered_at),
    created_at: strOf(row.created_at) || new Date().toISOString(),
  };
}

/** OrderRecord → the row we POST (the exact public.orders columns). */
export function orderToRow(order: OrderRecord): Record<string, unknown> {
  return {
    order_id: order.order_id,
    session_id: order.session_id,
    amount_total: Math.round(order.amount_total),
    currency: order.currency,
    basket: order.basket,
    customer_email: order.customer_email,
    customer_name: order.customer_name,
    status: order.status,
    supplier_csv: order.supplier_csv,
    csv_filename: order.csv_filename,
    warnings: order.warnings,
    exported_at: order.exported_at,
    delivered_at: order.delivered_at,
    created_at: order.created_at,
  };
}

/* ── REST store ───────────────────────────────────────────────────────────── */

/**
 * Build the store over Supabase REST with the service-role key. `fetchImpl` is
 * injectable so the poll tests run against a fake database with no network.
 */
export function createOrdersStore(
  config: OrdersStoreConfig,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): OrderExportStore {
  const base = `${config.url}/rest/v1`;
  const authHeaders: Record<string, string> = {
    apikey: config.serviceKey,
    Authorization: `Bearer ${config.serviceKey}`,
    Accept: "application/json",
  };

  async function request(
    path: string,
    init: { method: string; body?: string; prefer?: string },
  ): Promise<{ status: number; ok: boolean; json: unknown }> {
    const headers: Record<string, string> = { ...authHeaders };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.prefer) headers["Prefer"] = init.prefer;
    const res = await fetchImpl(`${base}${path}`, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const text = await res.text();
    let json: unknown = undefined;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, ok: res.ok, json };
  }

  const errorText = (json: unknown, status: number): string => {
    if (json && typeof json === "object") {
      const rec = json as Record<string, unknown>;
      const message = strOf(rec.message) || strOf(rec.error_description) || strOf(rec.error);
      if (message !== "") return message;
    }
    return `Supabase request failed (HTTP ${status})`;
  };

  return {
    async loadProducts(): Promise<OrderExportProduct[]> {
      const res = await request(
        `/products?select=id,category,name,brand,price_gbp,specs&limit=2000`,
        { method: "GET" },
      );
      if (!res.ok || !Array.isArray(res.json)) return [];
      return (res.json as ProductRestRow[])
        .map(rowToExportProduct)
        .filter((p): p is OrderExportProduct => p !== null);
    },

    async lastOrderCreatedAt(): Promise<string | null> {
      const res = await request(`/${ORDERS_TABLE}?select=created_at&order=created_at.desc&limit=1`, {
        method: "GET",
      });
      if (!res.ok || !Array.isArray(res.json) || res.json.length === 0) return null;
      const first = res.json[0] as { created_at?: unknown };
      return strOf(first.created_at) || null;
    },

    async existingSessionIds(sessionIds: string[]): Promise<Set<string>> {
      const out = new Set<string>();
      if (sessionIds.length === 0) return out;
      const list = sessionIds.map((id) => `"${id.replace(/"/g, "")}"`).join(",");
      const res = await request(
        `/${ORDERS_TABLE}?select=session_id&session_id=in.(${encodeURIComponent(list)})`,
        { method: "GET" },
      );
      if (!res.ok || !Array.isArray(res.json)) return out;
      for (const row of res.json as { session_id?: unknown }[]) {
        const id = strOf(row.session_id);
        if (id !== "") out.add(id);
      }
      return out;
    },

    async insertOrder(order: OrderRecord): Promise<{ inserted: boolean; error?: string }> {
      const res = await request(`/${ORDERS_TABLE}`, {
        method: "POST",
        body: JSON.stringify(orderToRow(order)),
        // Idempotency: a session_id that is already stored is silently skipped
        // (the unique constraint on session_id). We get the inserted rows back.
        prefer: "resolution=ignore-duplicates,return=representation",
      });
      if (!res.ok) return { inserted: false, error: errorText(res.json, res.status) };
      const inserted = Array.isArray(res.json) ? res.json.length > 0 : false;
      return { inserted };
    },

    async listOrders(): Promise<{ orders: OrderRecord[]; error?: string }> {
      const res = await request(
        `/${ORDERS_TABLE}?select=*&order=created_at.desc&limit=${ORDERS_LIST_LIMIT}`,
        { method: "GET" },
      );
      if (!res.ok) return { orders: [], error: errorText(res.json, res.status) };
      const rows = Array.isArray(res.json) ? (res.json as OrderRestRow[]) : [];
      return { orders: rows.map(rowToOrder).filter((o): o is OrderRecord => o !== null) };
    },

    async setDelivered(orderId: string, delivered: boolean): Promise<{ ok: boolean; error?: string }> {
      const now = new Date().toISOString();
      const res = await request(
        `/${ORDERS_TABLE}?order_id=eq.${encodeURIComponent(orderId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            status: delivered ? "delivered" : "exported",
            delivered_at: delivered ? now : null,
            updated_at: now,
          }),
          prefer: "return=minimal",
        },
      );
      if (!res.ok) return { ok: false, error: errorText(res.json, res.status) };
      return { ok: true };
    },
  };
}

/** Exported for tests that want to check the rounded pence → GBP boundary. */
export const roundPounds = round2;
