/**
 * scripts/checkout-session.test.ts — checkout v2 unit tests (bun test).
 *
 * Everything runs against a STUBBED Stripe client / fetch: no network, no real
 * key, no database. Covered:
 *   • line-item maths (retail inc. VAT → pence) incl. the £20-per-wheel delivery
 *     line (packages count as 4 wheels) and the flat tyre / accessory lines, so
 *     the session total equals what the basket page shows;
 *   • the session payload (mode payment, automatic tax off, billing + email +
 *     GB shipping address collected, success/cancel URLs, order metadata);
 *   • Stripe form serialisation;
 *   • the fallback path (no secret key, Stripe error, no session URL) and that
 *     the key never appears in any response;
 *   • session verification for /order/thanks (paid only when Stripe says paid);
 *   • the HTTP handler + Netlify adapter;
 *   • the server-side catalogue loader (Supabase REST with sample fallback);
 *   • the browser helper's endpoint fallback.
 *
 * Run:  bun test scripts/checkout-session.test.ts   (or: bun run test:checkout-v2)
 */
import { describe, expect, test } from "bun:test";
import {
  buildOrderId,
  buildSessionParams,
  buildShippingLines,
  CHECKOUT_CANCEL_URL,
  CHECKOUT_SUCCESS_URL,
  linesTotalPence,
  parseBasketItems,
  penceFromGbp,
  toStripeForm,
} from "../src/lib/checkout-session";
import type { CatalogueItem, StripeSessionParams } from "../src/lib/checkout-session";
import {
  createStripeCheckoutClient,
  isUsableSecretKey,
  readFallbackCheckoutUrl,
  readStripeSecretKey,
  StripeApiError,
} from "../src/lib/checkout-stripe-api";
import type { StripeCheckoutClient, StripeCheckoutSession } from "../src/lib/checkout-stripe-api";
import {
  createCheckout,
  orderSummaryFromSession,
  verifyCheckoutSession,
} from "../src/lib/checkout-service";
import { handleCheckoutRequest } from "../src/lib/checkout-http";
import { handler as netlifyHandler, requestFromNetlifyEvent } from "../src/lib/checkout-netlify";
import { loadCatalogueForCheckout } from "../src/lib/checkout-catalogue";
import {
  checkoutItemsFromLines,
  requestCheckoutSession,
  verifyCheckoutSessionApi,
} from "../src/lib/checkout-api";

/* ── fixtures ─────────────────────────────────────────────────────────────── */

const WHEEL: CatalogueItem = {
  id: "w-hero",
  category: "wheels",
  name: "Hero H1",
  brand: "N2 Forged",
  priceIncVat: 150,
};
const WHEEL_CHEAP: CatalogueItem = {
  id: "w-two",
  category: "wheels",
  name: "Two",
  brand: "",
  priceIncVat: 99.99,
};
const PACKAGE: CatalogueItem = {
  id: "pkg-track",
  category: "packages",
  name: "Track Day",
  brand: "N2",
  priceIncVat: 1200,
};
const TYRE: CatalogueItem = {
  id: "t-sp01",
  category: "tyres",
  name: "SP-01",
  brand: "Strada",
  priceIncVat: 85.5,
};
const ACCESSORY: CatalogueItem = {
  id: "a-caps",
  category: "accessories",
  name: "Centre Caps",
  brand: "",
  priceIncVat: 25,
};
const CATALOGUE = [WHEEL, WHEEL_CHEAP, PACKAGE, TYRE, ACCESSORY];

const SECRET_KEY = "sk_test_stub_secret_key_123";

/** A stubbed Stripe client that records what it was asked to create. */
function stubStripe(options: {
  session?: Partial<StripeCheckoutSession>;
  createError?: Error;
  retrieve?: StripeCheckoutSession;
  retrieveError?: Error;
} = {}): {
  client: StripeCheckoutClient;
  created: StripeSessionParams[];
  retrieved: string[];
} {
  const created: StripeSessionParams[] = [];
  const retrieved: string[] = [];
  const client: StripeCheckoutClient = {
    async createSession(params: StripeSessionParams) {
      created.push(params);
      if (options.createError) throw options.createError;
      return {
        id: "cs_test_stub_1",
        url: "https://checkout.stripe.com/c/pay/cs_test_stub_1",
        amount_total: linesTotalPence(params.line_items),
        payment_status: "unpaid",
        ...options.session,
      } as StripeCheckoutSession;
    },
    async retrieveSession(sessionId: string) {
      retrieved.push(sessionId);
      if (options.retrieveError) throw options.retrieveError;
      return (
        options.retrieve ?? {
          id: sessionId,
          amount_total: 68000,
          amount_subtotal: 68000,
          currency: "gbp",
          payment_status: "paid",
          metadata: { order_id: "N2W-20261225T153000Z", source: "web" },
          customer_details: { email: "buyer@example.test" },
          line_items: {
            data: [
              {
                quantity: 4,
                amount_total: 60000,
                price: { product: { name: "N2 Forged Hero H1" } },
              },
              { quantity: 4, amount_total: 8000, description: "Wheel delivery" },
            ],
          },
        }
      );
    },
  };
  return { client, created, retrieved };
}

function responseInit(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/* ── parseBasketItems ─────────────────────────────────────────────────────── */

describe("parseBasketItems", () => {
  test("accepts the spec body [{ productId, qty }]", () => {
    const parsed = parseBasketItems([{ productId: "w-hero", qty: 4 }]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.items).toEqual([{ productId: "w-hero", qty: 4 }]);
  });

  test("accepts a raw JSON string body", () => {
    const parsed = parseBasketItems('[{"productId":"t-sp01","qty":2}]');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.items[0]).toEqual({ productId: "t-sp01", qty: 2 });
  });

  test("merges duplicate product ids and clamps the summed quantity", () => {
    const parsed = parseBasketItems([
      { productId: "w-hero", qty: 3 },
      { productId: "w-hero", qty: 99 },
    ]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.items).toHaveLength(1);
      expect(parsed.items[0].qty).toBe(99);
    }
  });

  test("rejects an empty array as empty_basket", () => {
    expect(parseBasketItems([])).toEqual({ ok: false, error: "empty_basket" });
  });

  test("rejects malformed bodies as invalid_body", () => {
    expect(parseBasketItems(null)).toEqual({ ok: false, error: "invalid_body" });
    expect(parseBasketItems("not json")).toEqual({ ok: false, error: "invalid_body" });
    expect(parseBasketItems({ productId: "w-hero", qty: 1 })).toEqual({
      ok: false,
      error: "invalid_body",
    });
    expect(parseBasketItems([{ productId: "", qty: 1 }])).toEqual({
      ok: false,
      error: "invalid_body",
    });
    expect(parseBasketItems([{ productId: "w-hero", qty: 0 }])).toEqual({
      ok: false,
      error: "invalid_body",
    });
    expect(parseBasketItems([{ productId: "w-hero", qty: "4" }])).toEqual({
      ok: false,
      error: "invalid_body",
    });
  });

  test("clamps a single quantity to 99", () => {
    const parsed = parseBasketItems([{ productId: "w-hero", qty: 500 }]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.items[0].qty).toBe(99);
  });
});

/* ── line-item maths ──────────────────────────────────────────────────────── */

describe("line-item maths incl. wheel shipping", () => {
  test("penceFromGbp converts retail inc. VAT to pence", () => {
    expect(penceFromGbp(150)).toBe(15000);
    expect(penceFromGbp(99.99)).toBe(9999);
    expect(penceFromGbp(85.5)).toBe(8550);
  });

  test("4 wheels: unit price from the catalogue + £20 per wheel delivery", () => {
    const built = buildSessionParams({
      items: [{ productId: "w-hero", qty: 4 }],
      catalogue: CATALOGUE,
      orderId: "N2W-20261225T153000Z",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const goods = built.value.lines[0];
    expect(goods).toEqual({
      name: "N2 Forged Hero H1",
      unitAmountPence: 15000,
      quantity: 4,
      currency: "gbp",
    });
    const shipping = built.value.lines[1];
    expect(shipping.unitAmountPence).toBe(2000);
    expect(shipping.quantity).toBe(4);
    expect(shipping.currency).toBe("gbp");
    expect(shipping.name).toContain("£20.00 per wheel");
    expect(built.value.totalPence).toBe(60000 + 8000);
    expect(linesTotalPence(built.value.lines)).toBe(68000);
  });

  test("a package counts as its 4 wheels for delivery", () => {
    const built = buildSessionParams({
      items: [{ productId: "pkg-track", qty: 1 }],
      catalogue: CATALOGUE,
      orderId: "N2W-20261225T153000Z",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.lines[0].unitAmountPence).toBe(120000);
    expect(built.value.lines[1].quantity).toBe(4);
    expect(built.value.lines[1].unitAmountPence).toBe(2000);
    expect(built.value.totalPence).toBe(120000 + 8000);
  });

  test("tyres only: no wheel delivery line, the flat tyre rate applies", () => {
    const built = buildSessionParams({
      items: [{ productId: "t-sp01", qty: 2 }],
      catalogue: CATALOGUE,
      orderId: "N2W-20261225T153000Z",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.lines).toHaveLength(2);
    expect(built.value.lines[0].unitAmountPence).toBe(8550);
    expect(built.value.lines[0].quantity).toBe(2);
    expect(built.value.lines[1].name).toBe("Tyre delivery");
    expect(built.value.lines[1].unitAmountPence).toBe(1400);
    expect(built.value.lines[1].quantity).toBe(1);
    expect(built.value.totalPence).toBe(17100 + 1400);
  });

  test("accessories only: the flat accessory rate applies", () => {
    const built = buildSessionParams({
      items: [{ productId: "a-caps", qty: 3 }],
      catalogue: CATALOGUE,
      orderId: "N2W-20261225T153000Z",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.lines[1]).toEqual({
      name: "Accessory delivery",
      unitAmountPence: 600,
      quantity: 1,
      currency: "gbp",
    });
    expect(built.value.totalPence).toBe(7500 + 600);
  });

  test("mixed basket: wheel line + tyre line + accessory line, total = sum", () => {
    const built = buildSessionParams({
      items: [
        { productId: "w-hero", qty: 2 },
        { productId: "t-sp01", qty: 1 },
        { productId: "a-caps", qty: 1 },
      ],
      catalogue: CATALOGUE,
      orderId: "N2W-20261225T153000Z",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const shipping = built.value.lines.slice(3);
    expect(shipping).toHaveLength(3);
    expect(shipping[0].quantity).toBe(2); // 2 wheels
    expect(shipping[1].unitAmountPence).toBe(1400);
    expect(shipping[2].unitAmountPence).toBe(600);
    const expected = 2 * 15000 + 8550 + 2500 + 2 * 2000 + 1400 + 600;
    expect(built.value.totalPence).toBe(expected);
  });

  test("buildShippingLines with no wheels produces no wheel line", () => {
    const lines = buildShippingLines(new Set(["tyres"]), 0);
    expect(lines.some((l) => /wheel/i.test(l.name))).toBe(false);
    expect(lines).toHaveLength(1);
  });

  test("an unknown product refuses the request (no invented price)", () => {
    const built = buildSessionParams({
      items: [{ productId: "does-not-exist", qty: 1 }],
      catalogue: CATALOGUE,
      orderId: "N2W-20261225T153000Z",
    });
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.error).toBe("unknown_product");
      expect(built.productId).toBe("does-not-exist");
    }
  });

  test("the charged unit price comes from the catalogue, not the request", () => {
    const built = buildSessionParams({
      items: [{ productId: "w-two", qty: 1, category: "wheels" }],
      catalogue: CATALOGUE,
      orderId: "N2W-20261225T153000Z",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.lines[0].unitAmountPence).toBe(9999);
    expect(built.value.lines[0].name).toBe("Two");
  });
});

/* ── session params ───────────────────────────────────────────────────────── */

describe("session params", () => {
  const built = buildSessionParams({
    items: [{ productId: "w-hero", qty: 4 }],
    catalogue: CATALOGUE,
    orderId: "N2W-20261225T153000Z",
  });

  test("mode payment, automatic tax OFF, billing + GB shipping collected", () => {
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const p = built.value.params;
    expect(p.mode).toBe("payment");
    expect(p.automatic_tax).toEqual({ enabled: false });
    expect(p.billing_address_collection).toBe("required");
    expect(p.shipping_address_collection).toEqual({ allowed_countries: ["GB"] });
  });

  test("success URL is /order/thanks on n2wheels.co.uk with the session placeholder", () => {
    expect(CHECKOUT_SUCCESS_URL).toBe(
      "https://n2wheels.co.uk/order/thanks/?session_id={CHECKOUT_SESSION_ID}",
    );
    expect(CHECKOUT_CANCEL_URL).toBe("https://n2wheels.co.uk/basket/");
    if (!built.ok) return;
    expect(built.value.params.success_url).toBe(CHECKOUT_SUCCESS_URL);
    expect(built.value.params.cancel_url).toBe(CHECKOUT_CANCEL_URL);
  });

  test("metadata carries order_id, basket and source=web", () => {
    if (!built.ok) return;
    const m = built.value.params.metadata;
    expect(m.order_id).toBe("N2W-20261225T153000Z");
    expect(m.source).toBe("web");
    expect(JSON.parse(m.basket)).toEqual([{ productId: "w-hero", qty: 4 }]);
  });

  test("buildOrderId is N2W-<UTC timestamp>", () => {
    expect(buildOrderId(new Date("2026-12-25T15:30:00.000Z"))).toBe("N2W-20261225T153000Z");
    expect(buildOrderId(new Date())).toMatch(/^N2W-\d{8}T\d{6}Z$/);
  });

  test("toStripeForm serialises nested line items and metadata", () => {
    if (!built.ok) return;
    const form = new URLSearchParams(toStripeForm(built.value.params));
    expect(form.get("mode")).toBe("payment");
    expect(form.get("line_items[0][price_data][currency]")).toBe("gbp");
    expect(form.get("line_items[0][price_data][product_data][name]")).toBe(
      "N2 Forged Hero H1",
    );
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("15000");
    expect(form.get("line_items[0][quantity]")).toBe("4");
    expect(form.get("line_items[1][price_data][unit_amount]")).toBe("2000");
    expect(form.get("line_items[1][quantity]")).toBe("4");
    expect(form.get("automatic_tax[enabled]")).toBe("false");
    expect(form.get("billing_address_collection")).toBe("required");
    expect(form.get("shipping_address_collection[allowed_countries][0]")).toBe("GB");
    expect(form.get("success_url")).toBe(CHECKOUT_SUCCESS_URL);
    expect(form.get("cancel_url")).toBe(CHECKOUT_CANCEL_URL);
    expect(form.get("metadata[order_id]")).toBe("N2W-20261225T153000Z");
    expect(form.get("metadata[source]")).toBe("web");
    expect(form.get("metadata[basket]")).toBe('[{"productId":"w-hero","qty":4}]');
  });
});

/* ── env + Stripe REST client (stubbed fetch) ─────────────────────────────── */

describe("secret key handling", () => {
  test("only sk_ / rk_ keys are usable — a publishable key counts as absent", () => {
    expect(isUsableSecretKey("sk_test_abc")).toBe(true);
    expect(isUsableSecretKey("rk_live_abc")).toBe(true);
    expect(isUsableSecretKey("pk_live_abc")).toBe(false);
    expect(isUsableSecretKey("")).toBe(false);
    expect(isUsableSecretKey(undefined)).toBe(false);
  });

  test("readStripeSecretKey / readFallbackCheckoutUrl read the env bag", () => {
    expect(readStripeSecretKey({})).toBeUndefined();
    expect(readStripeSecretKey({ STRIPE_SECRET_KEY: "  " })).toBeUndefined();
    expect(readStripeSecretKey({ STRIPE_SECRET_KEY: "pk_live_abc" })).toBeUndefined();
    expect(readStripeSecretKey({ STRIPE_SECRET_KEY: "sk_test_abc" })).toBe("sk_test_abc");
    expect(readFallbackCheckoutUrl({})).toBeUndefined();
    expect(readFallbackCheckoutUrl({ VITE_CHECKOUT_URL: "https://pay.example.test/x" })).toBe(
      "https://pay.example.test/x",
    );
  });
});

describe("Stripe REST client (stubbed fetch)", () => {
  test("createSession POSTs the form to /v1/checkout/sessions with the bearer key", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = createStripeCheckoutClient({
      secretKey: SECRET_KEY,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return responseInit(200, {
          id: "cs_test_abc",
          url: "https://checkout.stripe.com/c/pay/cs_test_abc",
          amount_total: 68000,
        });
      },
    });
    const built = buildSessionParams({
      items: [{ productId: "w-hero", qty: 4 }],
      catalogue: CATALOGUE,
      orderId: "N2W-20261225T153000Z",
    });
    if (!built.ok) throw new Error("fixture");
    const session = await client.createSession(built.value.params);
    expect(session.id).toBe("cs_test_abc");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(calls[0].init?.method).toBe("POST");
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${SECRET_KEY}`);
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const body = String(calls[0].init?.body);
    expect(body).toContain("line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=15000");
    expect(body).toContain("metadata%5Border_id%5D=N2W-20261225T153000Z");
  });

  test("retrieveSession GETs the session with line_items expanded", async () => {
    const calls: string[] = [];
    const client = createStripeCheckoutClient({
      secretKey: SECRET_KEY,
      fetchImpl: async (url) => {
        calls.push(url);
        return responseInit(200, { id: "cs_test_abc", payment_status: "paid" });
      },
    });
    const session = await client.retrieveSession("cs_test_abc");
    expect(session.id).toBe("cs_test_abc");
    expect(calls[0]).toBe(
      "https://api.stripe.com/v1/checkout/sessions/cs_test_abc?expand[]=line_items",
    );
  });

  test("a Stripe error becomes a StripeApiError without the secret key", async () => {
    const client = createStripeCheckoutClient({
      secretKey: SECRET_KEY,
      fetchImpl: async () =>
        responseInit(401, {
          error: { message: "Invalid API Key provided", code: "api_key_invalid" },
        }),
    });
    let caught: unknown;
    try {
      await client.retrieveSession("cs_test_abc");
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof StripeApiError).toBe(true);
    const err = caught as StripeApiError;
    expect(err.status).toBe(401);
    expect(err.code).toBe("api_key_invalid");
    expect(err.message).toContain("Invalid API Key");
    expect(err.message).not.toContain(SECRET_KEY);
  });
});

/* ── createCheckout: success + fallback paths ─────────────────────────────── */

describe("createCheckout", () => {
  test("success returns the Stripe URL and the exact session total", async () => {
    const { client, created } = stubStripe();
    const result = await createCheckout({
      rawBody: [{ productId: "w-hero", qty: 4 }],
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      catalogue: CATALOGUE,
      stripe: client,
      now: new Date("2026-12-25T15:30:00.000Z"),
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      ok: true,
      url: "https://checkout.stripe.com/c/pay/cs_test_stub_1",
      session_id: "cs_test_stub_1",
      order_id: "N2W-20261225T153000Z",
      amount_total: 68000,
    });
    expect(created).toHaveLength(1);
    expect(linesTotalPence(created[0].line_items)).toBe(68000);
    expect(created[0].metadata.order_id).toBe("N2W-20261225T153000Z");
  });

  test("missing key: fallback flag, no Stripe call, null url when no link configured", async () => {
    const { client, created } = stubStripe();
    const result = await createCheckout({
      rawBody: [{ productId: "w-hero", qty: 4 }],
      env: {},
      catalogue: CATALOGUE,
      stripe: undefined,
      now: new Date("2026-12-25T15:30:00.000Z"),
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      ok: false,
      fallback: true,
      url: null,
      reason: "no_key",
    });
    expect(created).toHaveLength(0);
    expect(client).toBeDefined();
  });

  test("missing key with a configured payment link returns that link for the fallback", async () => {
    const result = await createCheckout({
      rawBody: [{ productId: "w-hero", qty: 4 }],
      env: { VITE_CHECKOUT_URL: "https://pay.example.test/fixed-link" },
      catalogue: CATALOGUE,
    });
    expect(result.body).toEqual({
      ok: false,
      fallback: true,
      url: "https://pay.example.test/fixed-link",
      reason: "no_key",
    });
  });

  test("a publishable key is treated as no key (fallback, not a Stripe call)", async () => {
    const result = await createCheckout({
      rawBody: [{ productId: "w-hero", qty: 4 }],
      env: { STRIPE_SECRET_KEY: "pk_live_not_a_secret" },
      catalogue: CATALOGUE,
    });
    expect(result.body.ok).toBe(false);
    if (!result.body.ok && "fallback" in result.body) {
      expect(result.body.fallback).toBe(true);
      expect(result.body.reason).toBe("no_key");
    }
  });

  test("Stripe failure: fallback flag with the payment link, never a dead end", async () => {
    const { client } = stubStripe({
      createError: new StripeApiError("Stripe is down", 500),
    });
    const result = await createCheckout({
      rawBody: [{ productId: "w-hero", qty: 4 }],
      env: {
        STRIPE_SECRET_KEY: SECRET_KEY,
        VITE_CHECKOUT_URL: "https://pay.example.test/fixed-link",
      },
      catalogue: CATALOGUE,
      stripe: client,
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      ok: false,
      fallback: true,
      url: "https://pay.example.test/fixed-link",
      reason: "stripe_error",
    } as const);
  });

  test("a session without a URL falls back too", async () => {
    const { client } = stubStripe({ session: { url: null } });
    const result = await createCheckout({
      rawBody: [{ productId: "w-hero", qty: 4 }],
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      catalogue: CATALOGUE,
      stripe: client,
    });
    expect(result.body).toEqual({
      ok: false,
      fallback: true,
      url: null,
      reason: "no_session_url",
    });
  });

  test("empty basket / malformed body / unknown product are 400s, not fallbacks", async () => {
    const { client, created } = stubStripe();
    const empty = await createCheckout({
      rawBody: [],
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      catalogue: CATALOGUE,
      stripe: client,
    });
    expect(empty.status).toBe(400);
    expect(empty.body).toEqual({
      ok: false,
      fallback: false,
      error: "empty_basket",
      status: 400,
    });

    const bad = await createCheckout({
      rawBody: "nope",
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      catalogue: CATALOGUE,
      stripe: client,
    });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ ok: false, fallback: false, error: "invalid_body" });

    const unknown = await createCheckout({
      rawBody: [{ productId: "ghost", qty: 1 }],
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      catalogue: CATALOGUE,
      stripe: client,
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({
      ok: false,
      fallback: false,
      error: "unknown_product",
    });
    expect(created).toHaveLength(0);
  });

  test("the secret key never appears in a success or a failure response", async () => {
    const okStripe = stubStripe();
    const ok = await createCheckout({
      rawBody: [{ productId: "w-hero", qty: 1 }],
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      catalogue: CATALOGUE,
      stripe: okStripe.client,
    });
    expect(JSON.stringify(ok.body)).not.toContain(SECRET_KEY);

    const badStripe = stubStripe({
      createError: new StripeApiError(`rejected key ${SECRET_KEY}`, 401),
    });
    const bad = await createCheckout({
      rawBody: [{ productId: "w-hero", qty: 1 }],
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      catalogue: CATALOGUE,
      stripe: badStripe.client,
    });
    expect(JSON.stringify(bad.body)).not.toContain(SECRET_KEY);
    expect(bad.body).toMatchObject({ ok: false, fallback: true, reason: "stripe_error" });
  });

  test("a stubbed client with no key in env still works when injected (test seam)", async () => {
    const { client, created } = stubStripe();
    const result = await createCheckout({
      rawBody: [{ productId: "t-sp01", qty: 1 }],
      env: {},
      catalogue: CATALOGUE,
      stripe: client,
    });
    expect(result.body.ok).toBe(true);
    expect(created).toHaveLength(1);
  });
});

/* ── verification for /order/thanks ───────────────────────────────────────── */

describe("verifyCheckoutSession", () => {
  test("a paid session returns the real order summary", async () => {
    const { client, retrieved } = stubStripe();
    const result = await verifyCheckoutSession({
      sessionId: "cs_test_stub_1",
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      stripe: client,
    });
    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    if (!result.body.ok) return;
    expect(retrieved).toEqual(["cs_test_stub_1"]);
    expect(result.body.order.paid).toBe(true);
    expect(result.body.order.payment_status).toBe("paid");
    expect(result.body.order.order_id).toBe("N2W-20261225T153000Z");
    expect(result.body.order.email).toBe("buyer@example.test");
    expect(result.body.order.totalPence).toBe(68000);
    expect(result.body.order.lines).toEqual([
      { name: "N2 Forged Hero H1", quantity: 4, amountPence: 60000 },
      { name: "Wheel delivery", quantity: 4, amountPence: 8000 },
    ]);
  });

  test("an unpaid session is NOT reported as paid", async () => {
    const { client } = stubStripe({
      retrieve: {
        id: "cs_test_stub_1",
        amount_total: 68000,
        payment_status: "unpaid",
        metadata: { order_id: "N2W-20261225T153000Z" },
        line_items: { data: [] },
      },
    });
    const result = await verifyCheckoutSession({
      sessionId: "cs_test_stub_1",
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      stripe: client,
    });
    expect(result.body.ok).toBe(true);
    if (!result.body.ok) return;
    expect(result.body.order.paid).toBe(false);
    expect(result.body.order.payment_status).toBe("unpaid");
  });

  test("missing or malformed session id → 400 missing_session", async () => {
    const { client, retrieved } = stubStripe();
    const missing = await verifyCheckoutSession({
      sessionId: null,
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      stripe: client,
    });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ ok: false, reason: "missing_session" });
    const malformed = await verifyCheckoutSession({
      sessionId: "not-a-session",
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      stripe: client,
    });
    expect(malformed.status).toBe(400);
    expect(retrieved).toHaveLength(0);
  });

  test("no key → 503 no_key; Stripe 404 → 404 not_found; other error → 502", async () => {
    const noKey = await verifyCheckoutSession({
      sessionId: "cs_test_stub_1",
      env: {},
    });
    expect(noKey.status).toBe(503);
    expect(noKey.body).toEqual({ ok: false, reason: "no_key" });

    const notFound = await verifyCheckoutSession({
      sessionId: "cs_test_stub_1",
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      stripe: stubStripe({ retrieveError: new StripeApiError("No such session", 404) }).client,
    });
    expect(notFound.status).toBe(404);
    expect(notFound.body).toEqual({ ok: false, reason: "not_found" });

    const failed = await verifyCheckoutSession({
      sessionId: "cs_test_stub_1",
      env: { STRIPE_SECRET_KEY: SECRET_KEY },
      stripe: stubStripe({ retrieveError: new StripeApiError("boom", 500) }).client,
    });
    expect(failed.status).toBe(502);
    expect(failed.body).toEqual({ ok: false, reason: "stripe_error" });
  });

  test("orderSummaryFromSession tolerates a session with no line items", () => {
    const summary = orderSummaryFromSession({
      id: "cs_test_1",
      amount_total: 5000,
      payment_status: "paid",
    });
    expect(summary.lines).toEqual([]);
    expect(summary.totalPence).toBe(5000);
    expect(summary.order_id).toBeNull();
    expect(summary.email).toBeNull();
    expect(summary.currency).toBe("gbp");
  });
});

/* ── HTTP handler + Netlify adapter ───────────────────────────────────────── */

describe("handleCheckoutRequest", () => {
  test("POST creates a session and answers JSON with no-store", async () => {
    const { client } = stubStripe();
    const res = await handleCheckoutRequest(
      new Request("https://n2wheels.co.uk/api/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([{ productId: "w-hero", qty: 4 }]),
      }),
      {
        env: { STRIPE_SECRET_KEY: SECRET_KEY },
        catalogue: CATALOGUE,
        stripe: client,
        now: new Date("2026-12-25T15:30:00.000Z"),
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { ok: boolean; url?: string; amount_total?: number };
    expect(body.ok).toBe(true);
    expect(body.url).toBe("https://checkout.stripe.com/c/pay/cs_test_stub_1");
    expect(body.amount_total).toBe(68000);
    expect(JSON.stringify(body)).not.toContain(SECRET_KEY);
  });

  test("POST with no key answers the fallback flag (200)", async () => {
    const res = await handleCheckoutRequest(
      new Request("https://n2wheels.co.uk/api/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([{ productId: "w-hero", qty: 4 }]),
      }),
      { env: {}, catalogue: CATALOGUE },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; fallback?: boolean; reason?: string };
    expect(body.ok).toBe(false);
    expect(body.fallback).toBe(true);
    expect(body.reason).toBe("no_key");
  });

  test("POST with malformed JSON is a 400, not a crash", async () => {
    const res = await handleCheckoutRequest(
      new Request("https://n2wheels.co.uk/api/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      }),
      { env: {} },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, fallback: false, error: "invalid_body" });
  });

  test("GET ?probe=1 reports availability as a boolean only", async () => {
    const noKey = await handleCheckoutRequest(
      new Request("https://n2wheels.co.uk/api/checkout?probe=1"),
      { env: {} },
    );
    expect(noKey.status).toBe(200);
    expect(await noKey.json()).toEqual({ ok: true, configured: false });

    const withKey = await handleCheckoutRequest(
      new Request("https://n2wheels.co.uk/api/checkout?probe=1"),
      { env: { STRIPE_SECRET_KEY: SECRET_KEY } },
    );
    const text = await withKey.text();
    expect(JSON.parse(text)).toEqual({ ok: true, configured: true });
    expect(text).not.toContain(SECRET_KEY);
  });

  test("GET ?session_id= verifies the session", async () => {
    const { client } = stubStripe();
    const res = await handleCheckoutRequest(
      new Request("https://n2wheels.co.uk/api/checkout?session_id=cs_test_stub_1"),
      { env: { STRIPE_SECRET_KEY: SECRET_KEY }, stripe: client },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; order?: { paid: boolean } };
    expect(body.ok).toBe(true);
    expect(body.order?.paid).toBe(true);
  });

  test("an unsupported method is a 405", async () => {
    const res = await handleCheckoutRequest(
      new Request("https://n2wheels.co.uk/api/checkout", { method: "DELETE" }),
      { env: {} },
    );
    expect(res.status).toBe(405);
  });
});

describe("Netlify adapter", () => {
  test("requestFromNetlifyEvent carries method, body and query", () => {
    const req = requestFromNetlifyEvent({
      httpMethod: "POST",
      rawUrl: "https://n2wheels.co.uk/api/checkout",
      headers: { "content-type": "application/json" },
      body: '[{"productId":"w-hero","qty":1}]',
    });
    expect(req.method).toBe("POST");
    expect(req.url).toBe("https://n2wheels.co.uk/api/checkout");

    const get = requestFromNetlifyEvent({
      httpMethod: "GET",
      path: "/api/checkout",
      queryStringParameters: { session_id: "cs_test_1" },
    });
    expect(get.url).toBe("https://n2wheels.co.uk/api/checkout?session_id=cs_test_1");
  });

  test("handler answers the Netlify { statusCode, headers, body } shape", async () => {
    const { client } = stubStripe();
    const result = await netlifyHandler(
      {
        httpMethod: "POST",
        rawUrl: "https://n2wheels.co.uk/api/checkout",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([{ productId: "w-hero", qty: 4 }]),
      },
      {},
      { env: { STRIPE_SECRET_KEY: SECRET_KEY }, catalogue: CATALOGUE, stripe: client },
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers["content-type"]).toContain("application/json");
    const body = JSON.parse(result.body) as { ok: boolean; amount_total: number };
    expect(body.ok).toBe(true);
    expect(body.amount_total).toBe(68000);
  });

  test("handler falls back honestly with no key", async () => {
    const result = await netlifyHandler(
      {
        httpMethod: "POST",
        rawUrl: "https://n2wheels.co.uk/api/checkout",
        body: JSON.stringify([{ productId: "w-hero", qty: 4 }]),
      },
      {},
      { env: {}, catalogue: CATALOGUE },
    );
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body) as { ok: boolean; fallback: boolean };
    expect(body.ok).toBe(false);
    expect(body.fallback).toBe(true);
  });
});

/* ── server-side catalogue loader ─────────────────────────────────────────── */

describe("loadCatalogueForCheckout", () => {
  test("with no Supabase config it returns the sample catalogue", async () => {
    const items = await loadCatalogueForCheckout({});
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((p) => p.id === "w-forza-r1-18")).toBe(true);
  });

  test("Supabase rows win, sample rows fill the gaps", async () => {
    const calls: string[] = [];
    const items = await loadCatalogueForCheckout(
      { VITE_SUPABASE_URL: "https://db.example.test", VITE_SUPABASE_ANON_KEY: "anon" },
      async (url) => {
        calls.push(url);
        return responseInit(200, [
          { id: "w-forza-r1-18", category: "wheels", name: "Forza R1", brand: "N2", price_gbp: 199.5 },
          { id: "bad-row", category: "nonsense", price_gbp: 10 },
          { id: "no-price", category: "tyres", price_gbp: null },
        ]);
      },
    );
    expect(calls[0]).toContain("/rest/v1/products?select=");
    const live = items.find((p) => p.id === "w-forza-r1-18");
    expect(live?.priceIncVat).toBe(199.5);
    expect(items.some((p) => p.id === "bad-row")).toBe(false);
    expect(items.some((p) => p.id === "no-price")).toBe(false);
    // a demo product the DB doesn't know is still available
    expect(items.some((p) => p.id === "t-strada-sp01")).toBe(true);
  });

  test("a failing Supabase read falls back to the sample catalogue", async () => {
    const items = await loadCatalogueForCheckout(
      { VITE_SUPABASE_URL: "https://db.example.test", VITE_SUPABASE_ANON_KEY: "anon" },
      async () => {
        throw new Error("network down");
      },
    );
    expect(items.some((p) => p.id === "w-forza-r1-18")).toBe(true);
  });
});

/* ── browser helper ───────────────────────────────────────────────────────── */

describe("checkout-api client helper", () => {
  test("checkoutItemsFromLines sends productId + qty (+ category), never a price", () => {
    const items = checkoutItemsFromLines([
      {
        id: "w-hero",
        category: "wheels",
        name: "Hero H1",
        brand: "N2",
        spec: "18\"",
        unitPriceIncVat: 150,
        image: "",
        quantity: 4,
      },
    ]);
    expect(items).toEqual([{ productId: "w-hero", qty: 4, category: "wheels" }]);
    expect(JSON.stringify(items)).not.toContain("150");
  });

  test("requestCheckoutSession posts the items and returns the endpoint JSON", async () => {
    const calls: { url: string; body?: string }[] = [];
    const result = await requestCheckoutSession(
      [
        {
          id: "w-hero",
          category: "wheels",
          name: "Hero H1",
          brand: "N2",
          spec: "",
          unitPriceIncVat: 150,
          image: "",
          quantity: 2,
        },
      ],
      async (url, init) => {
        calls.push({ url, body: String(init?.body ?? "") });
        return responseInit(200, {
          ok: true,
          url: "https://checkout.stripe.com/c/pay/cs_1",
          session_id: "cs_1",
          order_id: "N2W-20261225T153000Z",
          amount_total: 34000,
        });
      },
    );
    expect(calls[0].url).toBe("/api/checkout");
    expect(JSON.parse(calls[0].body ?? "[]")).toEqual([
      { productId: "w-hero", qty: 2, category: "wheels" },
    ]);
    expect(result?.ok).toBe(true);
  });

  test("falls through to the Netlify function path when /api/checkout is not JSON", async () => {
    const urls: string[] = [];
    const result = await requestCheckoutSession(
      [
        {
          id: "w-hero",
          category: "wheels",
          name: "Hero H1",
          brand: "N2",
          spec: "",
          unitPriceIncVat: 150,
          image: "",
          quantity: 1,
        },
      ],
      async (url) => {
        urls.push(url);
        if (url === "/api/checkout") {
          return new Response("<html>not found</html>", { status: 404 });
        }
        return responseInit(200, { ok: false, fallback: true, url: null, reason: "no_key" });
      },
    );
    expect(urls).toEqual(["/api/checkout", "/.netlify/functions/checkout"]);
    expect(result).toMatchObject({ ok: false, fallback: true });
  });

  test("returns null when no endpoint answers with our JSON", async () => {
    const result = await requestCheckoutSession(
      [
        {
          id: "w-hero",
          category: "wheels",
          name: "Hero H1",
          brand: "N2",
          spec: "",
          unitPriceIncVat: 150,
          image: "",
          quantity: 1,
        },
      ],
      async () => {
        throw new Error("offline");
      },
    );
    expect(result).toBeNull();
  });

  test("verifyCheckoutSessionApi GETs the session_id and returns the order", async () => {
    let called = "";
    const result = await verifyCheckoutSessionApi("cs_test_1", async (url) => {
      called = url;
      return responseInit(200, {
        ok: true,
        order: {
          order_id: "N2W-20261225T153000Z",
          session_id: "cs_test_1",
          paid: true,
          payment_status: "paid",
          email: "buyer@example.test",
          lines: [],
          subtotalPence: 68000,
          totalPence: 68000,
          currency: "gbp",
        },
      });
    });
    expect(called).toBe("/api/checkout?session_id=cs_test_1");
    expect(result?.ok).toBe(true);
  });
});
