/**
 * scripts/order-export.test.ts — order export unit tests (bun test).
 *
 * No network, no real keys, no database: Stripe, Supabase and the store are
 * stubbed. Covered:
 *   • the 12-column supplier CSV: exact header, column order, quoting, order
 *     reference reuse from metadata.order_id, PO ref, account number, item
 *     type, supplier item code (NOT our product id), unit cost ex VAT;
 *   • unit-cost resolution (feed trade price → retail ÷ margin → blank+warn);
 *   • test orders (Item Type TEST, test-order-<ref>.csv, DO NOT PICK/SHIP);
 *   • the poll cursor (first run lookback; stored order − 1h overlap);
 *   • idempotency: polling the same paid session twice yields ONE order + CSV;
 *   • paid-only capture, skip of already-stored sessions, missing-key honesty;
 *   • the Stripe session list query (status/payment_status/created[gte]) + pages;
 *   • the /api/orders endpoint: admin auth (401 / 403 / allow-list), list, poll,
 *     mark delivered; and the Netlify adapters (orders + scheduled poll);
 *   • no secret ever appears in any response body.
 *
 * Run:  bun test scripts/order-export.test.ts   (or: bun run test:order-export)
 */
import { describe, expect, test } from "bun:test";
import {
  basketFromSession,
  csvField,
  csvRow,
  findExportProduct,
  isTestSession,
  itemTypeFor,
  orderFromSession,
  orderIdFromSession,
  purchaseOrderNumber,
  resolveUnitCostExVat,
  safeRef,
  saleDateFromSession,
  SUPPLIER_ACCOUNT_NUMBER,
  SUPPLIER_CSV_HEADER,
  supplierCsvFilename,
} from "../src/lib/order-export";
import type { OrderExportProduct, OrderRecord, PaidSessionLike } from "../src/lib/order-export";
import {
  createOrdersStore,
  orderToRow,
  readOrdersStoreConfig,
  rowToExportProduct,
  rowToOrder,
} from "../src/lib/order-export-store";
import type { OrderExportStore } from "../src/lib/order-export-store";
import { createStripeOrderClient } from "../src/lib/order-export-stripe";
import {
  DEFAULT_LOOKBACK_DAYS,
  isPaidSession,
  POLL_OVERLAP_MS,
  pollPaidOrders,
  resolvePollSince,
} from "../src/lib/order-export-service";
import { authorizeOrdersAdmin, handleOrdersRequest } from "../src/lib/order-export-http";
import { handler as ordersHandler } from "../src/lib/order-export-netlify";
import { handler as pollHandler, pollLogLine } from "../src/lib/order-poll-netlify";
import type { EnvBag, FetchLike } from "../src/lib/checkout-stripe-api";
import { DEFAULT_PRICING_SETTINGS } from "../src/lib/pricing";

/* ── Fixtures ─────────────────────────────────────────────────────────────── */

const PRODUCTS: OrderExportProduct[] = [
  {
    id: "w-1",
    category: "wheels",
    name: "Bola CSR Gloss Black 18x8",
    brand: "Wolfrace",
    priceIncVat: 240,
    supplierId: "WOLF-1234",
    feedTradePriceGbp: 150,
  },
  {
    id: "t-1",
    category: "tyres",
    name: "Michelin Pilot Sport 5 225/40 R18",
    brand: "Michelin",
    priceIncVat: 120,
    supplierId: "TYR-99",
    feedRetailExVatGbp: 90,
  },
];

function session(over: Partial<PaidSessionLike> = {}): PaidSessionLike {
  return {
    id: "cs_test_abc123",
    created: Math.floor(Date.UTC(2026, 11, 25, 15, 30, 0) / 1000),
    amount_total: 46500,
    currency: "gbp",
    status: "complete",
    payment_status: "paid",
    customer_details: { email: "buyer@example.com", name: "Sam Buyer" },
    metadata: {
      order_id: "N2W-20261225T153000Z",
      basket: JSON.stringify([{ productId: "w-1", qty: 4, category: "wheels" }]),
      source: "web",
    },
    ...over,
  };
}

const NOW = new Date("2026-12-25T16:00:00Z");

/** In-memory store standing in for public.orders (idempotent on session_id). */
function memoryStore(initial: OrderRecord[] = []): OrderExportStore & { rows: OrderRecord[] } {
  const rows = [...initial];
  return {
    rows,
    async loadProducts() {
      return PRODUCTS;
    },
    async lastOrderCreatedAt() {
      if (rows.length === 0) return null;
      return [...rows].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0].created_at;
    },
    async existingSessionIds(ids: string[]) {
      const set = new Set(rows.map((r) => r.session_id));
      return new Set(ids.filter((id) => set.has(id)));
    },
    async insertOrder(order: OrderRecord) {
      if (rows.some((r) => r.session_id === order.session_id)) return { inserted: false };
      if (rows.some((r) => r.order_id === order.order_id)) return { inserted: false };
      rows.push(order);
      return { inserted: true };
    },
    async listOrders() {
      return { orders: [...rows] };
    },
    async setDelivered(orderId: string, delivered: boolean) {
      const row = rows.find((r) => r.order_id === orderId);
      if (!row) return { ok: false, error: "not found" };
      row.status = delivered ? "delivered" : "exported";
      row.delivered_at = delivered ? new Date().toISOString() : null;
      return { ok: true };
    },
  };
}

/** Minimal RFC-4180 line parser for asserting columns (handles quoted commas). */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/* ── CSV shape ────────────────────────────────────────────────────────────── */

describe("supplier CSV — 12 columns per docs/supplier-order-csv-spec.md", () => {
  test("header row is the exact 12-column supplier header", () => {
    const cols = SUPPLIER_CSV_HEADER.split(",");
    expect(cols.length).toBe(12);
    expect(SUPPLIER_CSV_HEADER).toBe(
      "External Reference,Sale Date,Sales Notes,Purchase Order Number,Customer Account Number,Vehicle VRM,Item Type,Item Code,Item Description,Item Quantity,Item Unit Cost,Item Source Supplier Account Number",
    );
  });

  test("csvField quotes only when needed (commas, quotes, newlines)", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField(4)).toBe("4");
    expect(csvField("a, b")).toBe('"a, b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("line1\nline2")).toBe('"line1\nline2"');
    expect(csvField(null)).toBe("");
    expect(csvRow(["a", 2, null, "x,y"])).toBe('a,2,,"x,y"');
  });

  test("a paid wheel order maps onto all 12 columns in order", () => {
    const order = orderFromSession(session(), { products: PRODUCTS, now: NOW });
    expect(order.supplier_csv).not.toBeNull();
    const lines = (order.supplier_csv as string).trim().split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toBe(SUPPLIER_CSV_HEADER);
    expect(lines[1]).toBe(
      [
        "N2W-20261225T153000Z", // 1 External Reference (metadata.order_id)
        "2026-12-25", // 2 Sale Date
        "Website order N2W-20261225T153000Z — paid online at n2wheels.co.uk (Stripe Checkout cs_test_abc123).", // 3 Sales Notes (no comma → unquoted)
        "N2W-PO-20261225T153000Z", // 4 Purchase Order Number
        SUPPLIER_ACCOUNT_NUMBER, // 5 Customer Account Number = N2W457
        "", // 6 Vehicle VRM (not known on the session)
        "WHEEL", // 7 Item Type
        "WOLF-1234", // 8 Item Code = SUPPLIER code, not our product id
        "Wolfrace Bola CSR Gloss Black 18x8", // 9 Item Description
        "4", // 10 Item Quantity
        "150.00", // 11 Item Unit Cost — ex-VAT trade cost, NOT the £240 retail
        "", // 12 Item Source Supplier Account Number (blank)
      ].join(","),
    );
    expect(order.status).toBe("exported");
    expect(order.csv_filename).toBe("order-N2W-20261225T153000Z.csv");
    expect(order.warnings).toEqual([]);
  });

  test("one row per basket line, with the supplier item type per category", () => {
    const s = session({
      metadata: {
        order_id: "N2W-20261225T153000Z",
        basket: JSON.stringify([
          { productId: "w-1", qty: 4, category: "wheels" },
          { productId: "t-1", qty: 4, category: "tyres" },
        ]),
        source: "web",
      },
    });
    const order = orderFromSession(s, { products: PRODUCTS, now: NOW });
    const lines = (order.supplier_csv as string).trim().split("\n");
    expect(lines.length).toBe(3);
    expect(lines[1].split(",")[6]).toBe("WHEEL");
    expect(lines[2].split(",")[6]).toBe("TYRE");
    // Tyre cost: retail ex VAT £90 ÷ trade margin 1.2 = £75.00 (derived, flagged).
    expect(lines[2].split(",")[10]).toBe("75.00");
    expect(order.warnings.some((w) => w.includes("derived from its retail price"))).toBe(true);
  });

  test("item type vocabulary for every category", () => {
    expect(itemTypeFor("wheels")).toBe("WHEEL");
    expect(itemTypeFor("packages")).toBe("WHEEL");
    expect(itemTypeFor("tyres")).toBe("TYRE");
    expect(itemTypeFor("accessories")).toBe("ACCESSORY");
    expect(itemTypeFor("mystery")).toBe("");
  });

  test("order reference is reused from metadata.order_id (never regenerated)", () => {
    expect(orderIdFromSession(session())).toBe("N2W-20261225T153000Z");
    const noMeta = session({ id: "cs_live_ZZZ999", metadata: {} });
    expect(orderIdFromSession(noMeta)).toBe("N2W-20261225-ZZZ999");
    expect(purchaseOrderNumber("N2W-20261225T153000Z")).toBe("N2W-PO-20261225T153000Z");
  });

  test("sale date is the session's UTC date", () => {
    expect(saleDateFromSession(session())).toBe("2026-12-25");
  });

  test("a test-flagged session is a TEST row: DO NOT PICK/SHIP, Item Type TEST", () => {
    const s = session({
      metadata: {
        order_id: "N2W-TEST-20261225",
        test: "true",
        basket: JSON.stringify([{ productId: "w-1", qty: 1, category: "wheels" }]),
      },
    });
    expect(isTestSession(s)).toBe(true);
    const order = orderFromSession(s, { products: PRODUCTS, now: NOW });
    expect(order.supplier_csv).toContain("TEST ORDER — DO NOT PICK/SHIP.");
    const row = (order.supplier_csv as string).trim().split("\n")[1];
    expect(row.split(",")[6]).toBe("TEST");
    expect(order.csv_filename).toBe("test-order-N2W-TEST-20261225.csv");
  });

  test("missing product → blank code/cost + honest warnings (nothing invented)", () => {
    const s = session({
      metadata: {
        order_id: "N2W-20261225T153000Z",
        basket: JSON.stringify([{ productId: "ghost-1", qty: 2 }]),
      },
    });
    const order = orderFromSession(s, { products: PRODUCTS, now: NOW });
    const row = (order.supplier_csv as string).trim().split("\n")[1];
    const cols = row.split(",");
    expect(cols[7]).toBe(""); // Item Code blank
    expect(cols[8]).toBe("ghost-1"); // description falls back to the id
    expect(cols[10]).toBe(""); // unit cost blank
    expect(order.warnings.some((w) => w.includes("not in the products table"))).toBe(true);
  });

  test("no basket metadata → order still captured, CSV left null, warning set", () => {
    const s = session({ metadata: { order_id: "N2W-20261225T153000Z", source: "web" } });
    const order = orderFromSession(s, { products: PRODUCTS, now: NOW });
    expect(order.supplier_csv).toBeNull();
    expect(order.status).toBe("paid");
    expect(order.warnings.some((w) => w.includes("no basket metadata"))).toBe(true);
  });

  test("vehicle VRM is carried when the session metadata has one, else blank", () => {
    const withVrm = session({
      metadata: {
        order_id: "N2W-20261225T153000Z",
        basket: JSON.stringify([{ productId: "w-1", qty: 1 }]),
        vrm: "sa15 vpr",
      },
    });
    const order = orderFromSession(withVrm, { products: PRODUCTS, now: NOW });
    const cols = parseCsvLine((order.supplier_csv as string).trim().split("\n")[1]);
    expect(cols.length).toBe(12);
    expect(cols[5]).toBe("SA15VPR");
    expect(parseCsvLine((order.supplier_csv as string).trim().split("\n")[1])[10]).toBe("150.00");
  });

  test("basketFromSession ignores a corrupt basket string", () => {
    expect(basketFromSession(session({ metadata: { basket: "not json" } }))).toEqual([]);
  });

  test("filename helpers are safe for arbitrary refs", () => {
    expect(supplierCsvFilename("N2W-20261225T153000Z", false)).toBe("order-N2W-20261225T153000Z.csv");
    expect(supplierCsvFilename("N2W-TEST-1", true)).toBe("test-order-N2W-TEST-1.csv");
    expect(safeRef("a/b c")).toBe("a-b-c");
  });
});

/* ── Unit cost ────────────────────────────────────────────────────────────── */

describe("unit cost ex VAT resolution", () => {
  test("feed trade price wins", () => {
    expect(resolveUnitCostExVat(PRODUCTS[0])).toEqual({ value: 150, source: "feed_trade" });
  });

  test("retail ex VAT ÷ trade margin when the feed has no trade price", () => {
    expect(resolveUnitCostExVat(PRODUCTS[1])).toEqual({ value: 75, source: "feed_retail_ex_vat" });
  });

  test("retail inc VAT ÷ (1+VAT) ÷ trade margin as the last resort", () => {
    const p: OrderExportProduct = { id: "x", category: "wheels", name: "X", priceIncVat: 144 };
    const cost = resolveUnitCostExVat(p, DEFAULT_PRICING_SETTINGS);
    // 144 / 1.2 = 120 ex VAT; / 1.2 = 100 trade
    expect(cost).toEqual({ value: 100, source: "retail_inc_vat" });
  });

  test("no price at all → null + missing (CSV leaves it blank)", () => {
    const p: OrderExportProduct = { id: "x", category: "wheels", name: "X", priceIncVat: 0 };
    expect(resolveUnitCostExVat(p)).toEqual({ value: null, source: "missing" });
  });

  test("findExportProduct prefers the category match", () => {
    const products: OrderExportProduct[] = [
      { id: "dup", category: "tyres", name: "Tyre dup", priceIncVat: 10 },
      { id: "dup", category: "wheels", name: "Wheel dup", priceIncVat: 20 },
    ];
    expect(findExportProduct({ productId: "dup", qty: 1, category: "wheels" }, products)?.name).toBe(
      "Wheel dup",
    );
  });
});

/* ── Poll cursor ──────────────────────────────────────────────────────────── */

describe("poll cursor logic", () => {
  test("first run (no stored orders) looks back the default window", () => {
    const since = resolvePollSince(null, NOW);
    expect(NOW.getTime() - since.getTime()).toBe(DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  });

  test("ORDER_POLL_LOOKBACK_DAYS overrides the first-run window", () => {
    const since = resolvePollSince(null, NOW, 2);
    expect(NOW.getTime() - since.getTime()).toBe(2 * 24 * 60 * 60 * 1000);
  });

  test("later runs scan from the newest stored order minus the 1-hour overlap", () => {
    const last = "2026-12-25T15:30:00.000Z";
    const since = resolvePollSince(last, NOW);
    expect(since.toISOString()).toBe("2026-12-25T14:30:00.000Z");
    expect(POLL_OVERLAP_MS).toBe(60 * 60 * 1000);
  });

  test("an unparseable cursor falls back to the lookback window", () => {
    const since = resolvePollSince("not-a-date", NOW);
    expect(NOW.getTime() - since.getTime()).toBe(DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  });

  test("only paid, complete sessions count as orders", () => {
    expect(isPaidSession(session())).toBe(true);
    expect(isPaidSession(session({ payment_status: "unpaid" }))).toBe(false);
    expect(isPaidSession(session({ status: "expired" }))).toBe(false);
  });
});

/* ── Poll + idempotency ───────────────────────────────────────────────────── */

function stubStripe(sessions: PaidSessionLike[], seen?: { since?: number }) {
  return {
    async listPaidSessions(createdGteSeconds: number): Promise<PaidSessionLike[]> {
      if (seen) seen.since = createdGteSeconds;
      return sessions;
    },
  };
}

const ENV: EnvBag = {
  STRIPE_SECRET_KEY: "sk_test_stubkey_never_printed",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-stub",
  VITE_SUPABASE_URL: "https://proj.supabase.co",
  VITE_SUPABASE_ANON_KEY: "anon-stub",
  VITE_ADMIN_EMAILS: "owner@n2wheels.co.uk",
};

describe("pollPaidOrders", () => {
  test("captures a paid session once and builds its supplier CSV", async () => {
    const store = memoryStore();
    const report = await pollPaidOrders({
      env: ENV,
      store,
      stripe: stubStripe([session()]),
      products: PRODUCTS,
      now: NOW,
    });
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.new_orders).toBe(1);
    expect(report.skipped).toBe(0);
    expect(store.rows.length).toBe(1);
    expect(store.rows[0].order_id).toBe("N2W-20261225T153000Z");
    expect(store.rows[0].supplier_csv).toContain("WOLF-1234");
    expect(report.orders[0].csv).toBe(true);
  });

  test("idempotency: polling the SAME session twice yields ONE order and ONE CSV", async () => {
    const store = memoryStore();
    const stripe = stubStripe([session()]);
    const first = await pollPaidOrders({ env: ENV, store, stripe, products: PRODUCTS, now: NOW });
    const second = await pollPaidOrders({ env: ENV, store, stripe, products: PRODUCTS, now: NOW });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.new_orders).toBe(1);
    expect(second.new_orders).toBe(0);
    expect(second.skipped).toBe(1);
    expect(store.rows.length).toBe(1);
    expect(store.rows[0].supplier_csv).not.toBeNull();
  });

  test("a session already in the database is skipped before any CSV is built", async () => {
    const existing = orderFromSession(session(), { products: PRODUCTS, now: NOW });
    const store = memoryStore([existing]);
    let productsLoaded = false;
    const spyStore: OrderExportStore = {
      ...store,
      async loadProducts() {
        productsLoaded = true;
        return PRODUCTS;
      },
    };
    const report = await pollPaidOrders({
      env: ENV,
      store: spyStore,
      stripe: stubStripe([session()]),
      now: NOW,
    });
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.new_orders).toBe(0);
    expect(report.skipped).toBe(1);
    expect(productsLoaded).toBe(false);
  });

  test("unpaid / expired sessions are never stored", async () => {
    const store = memoryStore();
    const report = await pollPaidOrders({
      env: ENV,
      store,
      stripe: stubStripe([
        session({ id: "cs_unpaid", payment_status: "unpaid" }),
        session({ id: "cs_expired", status: "expired" }),
      ]),
      products: PRODUCTS,
      now: NOW,
    });
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.paid).toBe(0);
    expect(report.new_orders).toBe(0);
    expect(store.rows.length).toBe(0);
  });

  test("cursor passed to Stripe = newest stored order − 1h overlap", async () => {
    const existing = orderFromSession(session(), { products: PRODUCTS, now: NOW });
    const store = memoryStore([existing]);
    const seen: { since?: number } = {};
    await pollPaidOrders({ env: ENV, store, stripe: stubStripe([], seen), now: NOW });
    expect(seen.since).toBe(Math.floor((Date.parse(existing.created_at) - POLL_OVERLAP_MS) / 1000));
  });

  test("no Stripe key → honest refusal, nothing stored", async () => {
    const store = memoryStore();
    const report = await pollPaidOrders({
      env: { ...ENV, STRIPE_SECRET_KEY: "" },
      store,
      now: NOW,
    });
    expect(report.ok).toBe(false);
    if (report.ok) return;
    expect(report.reason).toBe("no_stripe_key");
    expect(store.rows.length).toBe(0);
  });

  test("no service-role key → honest refusal", async () => {
    const report = await pollPaidOrders({
      env: { ...ENV, SUPABASE_SERVICE_ROLE_KEY: "" },
      stripe: stubStripe([session()]),
      now: NOW,
    });
    expect(report.ok).toBe(false);
    if (report.ok) return;
    expect(report.reason).toBe("no_supabase_service_key");
  });

  test("a Stripe list failure is reported, not thrown", async () => {
    const store = memoryStore();
    const report = await pollPaidOrders({
      env: ENV,
      store,
      stripe: {
        async listPaidSessions() {
          throw new Error("Stripe is down");
        },
      },
      now: NOW,
    });
    expect(report.ok).toBe(false);
    if (report.ok) return;
    expect(report.reason).toBe("stripe_error");
  });

  test("the scheduled function's log line never contains a key", async () => {
    const store = memoryStore();
    const report = await pollPaidOrders({
      env: ENV,
      store,
      stripe: stubStripe([session()]),
      products: PRODUCTS,
      now: NOW,
    });
    const line = pollLogLine(report);
    expect(line).toContain("[orders-poll]");
    expect(line).not.toContain("sk_test_stubkey_never_printed");
    expect(line).not.toContain("service-role-stub");
  });
});

/* ── Stripe list client ───────────────────────────────────────────────────── */

describe("Stripe paid-session list client", () => {
  test("asks for complete + paid sessions since the cursor", async () => {
    const urls: string[] = [];
    const client = createStripeOrderClient({
      secretKey: "sk_test_stubkey_never_printed",
      fetchImpl: (async (input: string) => {
        urls.push(input);
        return jsonResponse({ object: "list", data: [{ id: "cs_1" }], has_more: false });
      }) as unknown as FetchLike,
    });
    const list = await client.listPaidSessions(1766000000);
    expect(list.map((s) => s.id)).toEqual(["cs_1"]);
    expect(urls.length).toBe(1);
    expect(urls[0]).toContain("/checkout/sessions?");
    expect(urls[0]).toContain("status=complete");
    expect(urls[0]).toContain("payment_status=paid");
    expect(urls[0]).toContain("created%5Bgte%5D=1766000000");
    expect(urls[0]).toContain("limit=100");
  });

  test("follows has_more with starting_after", async () => {
    const calls: string[] = [];
    const client = createStripeOrderClient({
      secretKey: "sk_test_x",
      fetchImpl: (async (input: string) => {
        calls.push(input);
        if (calls.length === 1) {
          return jsonResponse({ data: [{ id: "cs_1" }], has_more: true });
        }
        return jsonResponse({ data: [{ id: "cs_2" }], has_more: false });
      }) as unknown as FetchLike,
    });
    const list = await client.listPaidSessions(100);
    expect(list.map((s) => s.id)).toEqual(["cs_1", "cs_2"]);
    expect(calls[1]).toContain("starting_after=cs_1");
  });

  test("an HTTP error becomes a StripeApiError without the key", async () => {
    const client = createStripeOrderClient({
      secretKey: "sk_test_stubkey_never_printed",
      fetchImpl: (async () =>
        jsonResponse({ error: { message: "Invalid API Key provided" } }, 401)) as unknown as FetchLike,
    });
    let message = "";
    try {
      await client.listPaidSessions(100);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("Invalid API Key");
    expect(message).not.toContain("sk_test_stubkey_never_printed");
  });
});

/* ── Store row mapping + REST shape ───────────────────────────────────────── */

describe("Supabase store mapping", () => {
  test("a products row maps specs.supplierId + specs.feed trade price", () => {
    const p = rowToExportProduct({
      id: "imp-wolf-1",
      category: "wheels",
      name: "Bola",
      brand: "Wolfrace",
      price_gbp: 240,
      specs: {
        supplierId: "WOLF-1234",
        feed: { tradePriceGbp: 150, priceSource: "tradePrice" },
      },
    });
    expect(p).toEqual({
      id: "imp-wolf-1",
      category: "wheels",
      name: "Bola",
      brand: "Wolfrace",
      priceIncVat: 240,
      supplierId: "WOLF-1234",
      feedTradePriceGbp: 150,
    });
  });

  test("an order round-trips through the orders row shape", () => {
    const order = orderFromSession(session(), { products: PRODUCTS, now: NOW });
    const row = orderToRow(order);
    expect(row.session_id).toBe("cs_test_abc123");
    expect(row.status).toBe("exported");
    expect(row.supplier_csv).toBe(order.supplier_csv);
    const back = rowToOrder(row as Record<string, unknown>);
    expect(back).not.toBeNull();
    expect(back?.order_id).toBe(order.order_id);
    expect(back?.basket).toEqual(order.basket);
    expect(back?.warnings).toEqual([]);
  });

  test("store config needs the URL and the service-role key", () => {
    expect(readOrdersStoreConfig({ VITE_SUPABASE_URL: "https://x.supabase.co" })).toBeNull();
    expect(readOrdersStoreConfig({ SUPABASE_SERVICE_ROLE_KEY: "k" })).toBeNull();
    expect(readOrdersStoreConfig({ SUPABASE_URL: "https://x.supabase.co/", SUPABASE_SERVICE_ROLE_KEY: "k" })).toEqual({
      url: "https://x.supabase.co",
      serviceKey: "k",
    });
  });

  test("insert uses ignore-duplicates (idempotent) and reports whether a row landed", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const store = createOrdersStore(
      { url: "https://proj.supabase.co", serviceKey: "service-role-stub" },
      (async (input: string, init?: RequestInit) => {
        calls.push({ url: input, init: init ?? {} });
        if (calls.length === 1) return jsonResponse([{ order_id: "N2W-1" }], 201);
        return jsonResponse([], 201);
      }) as unknown as FetchLike,
    );
    const order = orderFromSession(session(), { products: PRODUCTS, now: NOW });
    const first = await store.insertOrder(order);
    const second = await store.insertOrder(order);
    expect(first).toEqual({ inserted: true });
    expect(second).toEqual({ inserted: false });
    expect(calls[0].url).toBe("https://proj.supabase.co/rest/v1/orders");
    expect(calls[0].init.method).toBe("POST");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Prefer).toContain("resolution=ignore-duplicates");
    expect(headers.Authorization).toBe("Bearer service-role-stub");
  });

  test("setDelivered PATCHes status + delivered_at", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const store = createOrdersStore(
      { url: "https://proj.supabase.co", serviceKey: "service-role-stub" },
      (async (input: string, init?: RequestInit) => {
        calls.push({ url: input, init: init ?? {} });
        return new Response(null, { status: 204 });
      }) as unknown as FetchLike,
    );
    const res = await store.setDelivered("N2W-1", true);
    expect(res.ok).toBe(true);
    expect(calls[0].url).toContain("/rest/v1/orders?order_id=eq.N2W-1");
    expect(calls[0].init.method).toBe("PATCH");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.status).toBe("delivered");
    expect(typeof body.delivered_at).toBe("string");
  });

  test("existingSessionIds queries only the given ids", async () => {
    let url = "";
    const store = createOrdersStore(
      { url: "https://proj.supabase.co", serviceKey: "k" },
      (async (input: string) => {
        url = input;
        return jsonResponse([{ session_id: "cs_1" }]);
      }) as unknown as FetchLike,
    );
    const set = await store.existingSessionIds(["cs_1", "cs_2"]);
    expect([...set]).toEqual(["cs_1"]);
    expect(url).toContain("select=session_id");
    expect(url).toContain("session_id=in.");
  });
});

/* ── /api/orders endpoint ─────────────────────────────────────────────────── */

function authedRequest(url: string, token: string, init: RequestInit = {}): Request {
  return new Request(`https://n2wheels.co.uk${url}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
}

const authFetch = ((input: string) => {
  if (input.includes("/auth/v1/user")) return Promise.resolve(jsonResponse({ email: "owner@n2wheels.co.uk" }));
  return Promise.resolve(jsonResponse({}));
}) as unknown as FetchLike;

describe("/api/orders endpoint", () => {
  test("no token → 401 not_signed_in", async () => {
    const res = await handleOrdersRequest(new Request("https://n2wheels.co.uk/api/orders"), {
      env: ENV,
      fetchImpl: authFetch,
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_signed_in");
  });

  test("no admin allow-list → 403 (never exposes orders to any account)", async () => {
    const res = await handleOrdersRequest(authedRequest("/api/orders", "tok"), {
      env: { ...ENV, VITE_ADMIN_EMAILS: "" },
      fetchImpl: authFetch,
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("admin_allow_list_not_set");
  });

  test("an account not on the allow-list → 403 not_admin", async () => {
    const res = await handleOrdersRequest(authedRequest("/api/orders", "tok"), {
      env: { ...ENV, VITE_ADMIN_EMAILS: "someone-else@example.com" },
      fetchImpl: authFetch,
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_admin");
  });

  test("admin lists orders (GET)", async () => {
    const store = memoryStore([orderFromSession(session(), { products: PRODUCTS, now: NOW })]);
    const res = await handleOrdersRequest(authedRequest("/api/orders", "tok"), {
      env: ENV,
      fetchImpl: authFetch,
      store,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; orders: OrderRecord[] };
    expect(body.ok).toBe(true);
    expect(body.orders.length).toBe(1);
    expect(body.orders[0].order_id).toBe("N2W-20261225T153000Z");
    expect(body.orders[0].supplier_csv).toContain("WOLF-1234");
  });

  test("POST ?action=poll runs the poll and reports what it captured", async () => {
    const store = memoryStore();
    const res = await handleOrdersRequest(
      authedRequest("/api/orders?action=poll", "tok", { method: "POST" }),
      {
        env: ENV,
        fetchImpl: authFetch,
        store,
        poll: () =>
          pollPaidOrders({ env: ENV, store, stripe: stubStripe([session()]), products: PRODUCTS, now: NOW }),
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; report: { new_orders: number } };
    expect(body.ok).toBe(true);
    expect(body.report.new_orders).toBe(1);
    expect(store.rows.length).toBe(1);
  });

  test("POST ?action=delivered marks the order delivered (and un-marks it)", async () => {
    const store = memoryStore([orderFromSession(session(), { products: PRODUCTS, now: NOW })]);
    const mark = await handleOrdersRequest(
      authedRequest("/api/orders?action=delivered", "tok", {
        method: "POST",
        body: JSON.stringify({ order_id: "N2W-20261225T153000Z", delivered: true }),
      }),
      { env: ENV, fetchImpl: authFetch, store },
    );
    expect(mark.status).toBe(200);
    expect(store.rows[0].status).toBe("delivered");
    const unmark = await handleOrdersRequest(
      authedRequest("/api/orders?action=delivered", "tok", {
        method: "POST",
        body: JSON.stringify({ order_id: "N2W-20261225T153000Z", delivered: false }),
      }),
      { env: ENV, fetchImpl: authFetch, store },
    );
    expect(unmark.status).toBe(200);
    expect(store.rows[0].status).toBe("exported");
    expect(store.rows[0].delivered_at).toBeNull();
  });

  test("unknown action → 400", async () => {
    const store = memoryStore();
    const res = await handleOrdersRequest(
      authedRequest("/api/orders?action=nonsense", "tok", { method: "POST" }),
      { env: ENV, fetchImpl: authFetch, store },
    );
    expect(res.status).toBe(400);
  });

  test("no response body ever carries the service-role or Stripe key", async () => {
    const store = memoryStore([orderFromSession(session(), { products: PRODUCTS, now: NOW })]);
    const res = await handleOrdersRequest(authedRequest("/api/orders", "tok"), {
      env: ENV,
      fetchImpl: authFetch,
      store,
    });
    const text = await res.text();
    expect(text).not.toContain("service-role-stub");
    expect(text).not.toContain("sk_test_stubkey_never_printed");
  });

  test("authorizeOrdersAdmin accepts the server-side ADMIN_EMAILS name too", async () => {
    const verdict = await authorizeOrdersAdmin(authedRequest("/api/orders", "tok"), {
      ...ENV,
      VITE_ADMIN_EMAILS: "",
      ADMIN_EMAILS: "Owner@N2Wheels.co.uk",
    }, authFetch);
    expect(verdict.ok).toBe(true);
  });
});

/* ── Netlify adapters ─────────────────────────────────────────────────────── */

describe("Netlify adapters", () => {
  test("orders function: GET lists orders as a classic (event → result)", async () => {
    const store = memoryStore([orderFromSession(session(), { products: PRODUCTS, now: NOW })]);
    const result = await ordersHandler(
      {
        httpMethod: "GET",
        rawUrl: "https://n2wheels.co.uk/api/orders",
        headers: { authorization: "Bearer tok" },
      },
      undefined,
      { env: ENV, fetchImpl: authFetch, store },
    );
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body) as { ok: boolean; orders: unknown[] };
    expect(body.ok).toBe(true);
    expect(body.orders.length).toBe(1);
  });

  test("orders function: POST poll keeps the query string from the event", async () => {
    const store = memoryStore();
    const result = await ordersHandler(
      {
        httpMethod: "POST",
        path: "/api/orders",
        queryStringParameters: { action: "poll" },
        headers: { authorization: "Bearer tok" },
      },
      undefined,
      {
        env: ENV,
        fetchImpl: authFetch,
        store,
        poll: () =>
          pollPaidOrders({ env: ENV, store, stripe: stubStripe([session()]), products: PRODUCTS, now: NOW }),
      },
    );
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).report.new_orders).toBe(1);
  });

  test("scheduled poll handler runs the poll and returns the report", async () => {
    const store = memoryStore();
    const result = await pollHandler(undefined, undefined, {
      env: ENV,
      store,
      stripe: stubStripe([session()]),
      products: PRODUCTS,
      now: NOW,
    });
    expect(result.statusCode).toBe(200);
    const report = JSON.parse(result.body) as { ok: boolean; new_orders: number };
    expect(report.ok).toBe(true);
    expect(report.new_orders).toBe(1);
    expect(store.rows.length).toBe(1);
  });
});
