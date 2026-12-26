/**
 * N2 Wheels — checkout v2 server service: create + verify Stripe Checkout
 * Sessions at the EXACT basket total.
 *
 * The one orchestration both server entry points call:
 *   • src/routes/api/checkout.ts  (TanStack Start server route, dev server)
 *   • src/lib/checkout-netlify.ts (Netlify Function bundled by export-netlify.ts)
 *
 * CREATE (POST /api/checkout, body `[{ productId, qty }]`)
 *   1. validate the body;
 *   2. no usable STRIPE_SECRET_KEY (local dev / not saved yet) → return the
 *      fallback flag so the UI keeps the configured payment link — checkout
 *      never dead-ends;
 *   3. load the catalogue SERVER-SIDE and price every line from it (the client
 *      never sends a price);
 *   4. create the Checkout Session (mode payment, automatic tax off, billing
 *      address + email + GB shipping address collected, success → /order/thanks,
 *      cancel → /basket, metadata order_id / basket / source=web);
 *   5. any Stripe failure → the same fallback flag, never a dead end and never
 *      a claimed order.
 *
 * VERIFY (GET /api/checkout?session_id=…)
 *   Retrieves the session with the secret key and returns the real order
 *   summary for /order/thanks. `paid` is true ONLY when Stripe reports the
 *   session's payment_status as "paid".
 *
 * NOTHING IS WRITTEN TO SUPABASE HERE: the database has no orders table, and
 * this module does not invent one (the order lives in the Stripe session —
 * order reference in metadata.order_id).
 */
import {
  buildOrderId,
  buildSessionParams,
  parseBasketItems,
} from "~/lib/checkout-session";
import type { CatalogueItem, StripeSessionParams } from "~/lib/checkout-session";
import { loadCatalogueForCheckout } from "~/lib/checkout-catalogue";
import {
  createStripeCheckoutClient,
  readFallbackCheckoutUrl,
  readStripeSecretKey,
  StripeApiError,
} from "~/lib/checkout-stripe-api";
import type {
  EnvBag,
  FetchLike,
  StripeCheckoutClient,
  StripeCheckoutSession,
} from "~/lib/checkout-stripe-api";
import type { PricingSettings } from "~/lib/pricing";

/** Why the endpoint answered with the payment-link fallback. */
export type CheckoutFallbackReason = "no_key" | "stripe_error" | "no_session_url";

/** POST /api/checkout response body. */
export type CreateCheckoutResponse =
  | {
      ok: true;
      /** Stripe's hosted Checkout URL the browser is sent to. */
      url: string;
      session_id: string;
      order_id: string;
      /** Exactly the sum of the session's line items (pence). */
      amount_total: number;
    }
  | {
      ok: false;
      /** True → the UI keeps its existing payment-link path. */
      fallback: true;
      /** The configured payment link when the server knows it, else null. */
      url: string | null;
      reason: CheckoutFallbackReason;
    }
  | {
      ok: false;
      fallback: false;
      error:
        | "empty_basket"
        | "invalid_body"
        | "unknown_product"
        | "catalogue_unavailable";
      status: number;
    };

export interface CheckoutHttpResult<T> {
  status: number;
  body: T;
}

export interface CreateCheckoutOptions {
  /** Parsed JSON body (or a raw JSON string) — `[{ productId, qty }]`. */
  rawBody: unknown;
  env: EnvBag;
  /** Injected transport (tests) — defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Clock override for the order reference (tests). */
  now?: Date;
  /** Pricing settings override (tests); defaults to the live settings. */
  settings?: PricingSettings;
  /** Catalogue override (tests); defaults to the server-side loader. */
  catalogue?: CatalogueItem[];
  /** Stripe client override (tests); defaults to the real REST client. */
  stripe?: StripeCheckoutClient;
}

/**
 * POST /api/checkout — create an exact-amount Stripe Checkout Session.
 * Always resolves to a JSON body + HTTP status; never throws.
 */
export async function createCheckout(
  options: CreateCheckoutOptions,
): Promise<CheckoutHttpResult<CreateCheckoutResponse>> {
  const { env } = options;
  const parsed = parseBasketItems(options.rawBody);
  if (!parsed.ok) {
    return {
      status: 400,
      body: { ok: false, fallback: false, error: parsed.error, status: 400 },
    };
  }

  // No usable secret key → the payment-link fallback (checkout never dead-ends).
  const secretKey = readStripeSecretKey(env);
  const fallbackUrl = readFallbackCheckoutUrl(env) ?? null;
  if (!secretKey && !options.stripe) {
    return {
      status: 200,
      body: { ok: false, fallback: true, url: fallbackUrl, reason: "no_key" },
    };
  }

  let catalogue = options.catalogue;
  if (!catalogue) {
    catalogue = await loadCatalogueForCheckout(env, options.fetchImpl);
  }

  const orderId = buildOrderId(options.now ?? new Date());
  const built = buildSessionParams({
    items: parsed.items,
    catalogue,
    orderId,
    ...(options.settings ? { settings: options.settings } : {}),
  });
  if (!built.ok) {
    return {
      status: 400,
      body: {
        ok: false,
        fallback: false,
        error: "unknown_product",
        status: 400,
      },
    };
  }

  const stripe =
    options.stripe ??
    createStripeCheckoutClient({
      secretKey: secretKey as string,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

  let session: StripeCheckoutSession;
  try {
    session = await stripe.createSession(built.value.params);
  } catch {
    // Any Stripe failure (bad key, API outage, timeout) → payment-link fallback.
    return {
      status: 200,
      body: { ok: false, fallback: true, url: fallbackUrl, reason: "stripe_error" },
    };
  }

  const url = typeof session.url === "string" ? session.url.trim() : "";
  if (url === "") {
    return {
      status: 200,
      body: { ok: false, fallback: true, url: fallbackUrl, reason: "no_session_url" },
    };
  }

  const amountTotal =
    typeof session.amount_total === "number" && Number.isFinite(session.amount_total)
      ? session.amount_total
      : built.value.totalPence;

  return {
    status: 200,
    body: {
      ok: true,
      url,
      session_id: session.id,
      order_id: orderId,
      amount_total: amountTotal,
    },
  };
}

/* ── Verification for /order/thanks ───────────────────────────────────────── */

export interface OrderSummaryLine {
  name: string;
  quantity: number;
  /** Line total in pence. */
  amountPence: number;
}

/** The real order summary read back from Stripe for the thanks page. */
export interface OrderSummary {
  order_id: string | null;
  session_id: string;
  /** True ONLY when Stripe reports payment_status === "paid". */
  paid: boolean;
  payment_status: string;
  email: string | null;
  lines: OrderSummaryLine[];
  subtotalPence: number;
  totalPence: number;
  currency: string;
}

export type VerifyCheckoutResponse =
  | { ok: true; order: OrderSummary }
  | {
      ok: false;
      reason: "missing_session" | "no_key" | "not_found" | "stripe_error";
    };

export interface VerifyCheckoutOptions {
  sessionId: string | null | undefined;
  env: EnvBag;
  fetchImpl?: FetchLike;
  stripe?: StripeCheckoutClient;
}

/** Stripe line item -> display line (product name, qty, line total pence). */
export function lineFromStripeItem(item: {
  description?: string | null;
  quantity?: number | null;
  amount_total?: number | null;
  price?: { product?: { name?: string | null } | string | null } | string | null;
}): OrderSummaryLine {
  const price = item.price;
  const product =
    price && typeof price === "object" && price.product && typeof price.product === "object"
      ? price.product
      : undefined;
  const productName =
    product && typeof product.name === "string" ? product.name.trim() : "";
  const description =
    typeof item.description === "string" ? item.description.trim() : "";
  const name = productName !== "" ? productName : description !== "" ? description : "Item";
  const quantity =
    typeof item.quantity === "number" && Number.isFinite(item.quantity) && item.quantity > 0
      ? Math.floor(item.quantity)
      : 1;
  const amountPence =
    typeof item.amount_total === "number" && Number.isFinite(item.amount_total)
      ? item.amount_total
      : 0;
  return { name, quantity, amountPence };
}

/** Map a retrieved Stripe session onto the summary the thanks page renders. */
export function orderSummaryFromSession(session: StripeCheckoutSession): OrderSummary {
  const data = Array.isArray(session.line_items?.data) ? session.line_items!.data! : [];
  const lines = data.map(lineFromStripeItem);
  const linesSum = lines.reduce((sum, l) => sum + l.amountPence, 0);
  const totalPence =
    typeof session.amount_total === "number" && Number.isFinite(session.amount_total)
      ? session.amount_total
      : linesSum;
  const subtotalPence =
    typeof session.amount_subtotal === "number" && Number.isFinite(session.amount_subtotal)
      ? session.amount_subtotal
      : linesSum;
  const orderId =
    session.metadata && typeof session.metadata.order_id === "string"
      ? session.metadata.order_id
      : null;
  const email =
    session.customer_details && typeof session.customer_details.email === "string"
      ? session.customer_details.email
      : null;
  const paymentStatus =
    typeof session.payment_status === "string" ? session.payment_status : "unknown";
  return {
    order_id: orderId,
    session_id: session.id,
    paid: paymentStatus === "paid",
    payment_status: paymentStatus,
    email,
    lines,
    subtotalPence,
    totalPence,
    currency:
      typeof session.currency === "string" && session.currency !== ""
        ? session.currency
        : "gbp",
  };
}

/**
 * GET /api/checkout?session_id=… — verify a Checkout Session server-side with
 * the secret key and return its real order summary. Never throws.
 */
export async function verifyCheckoutSession(
  options: VerifyCheckoutOptions,
): Promise<CheckoutHttpResult<VerifyCheckoutResponse>> {
  const sessionId =
    typeof options.sessionId === "string" ? options.sessionId.trim() : "";
  if (sessionId === "" || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
    return { status: 400, body: { ok: false, reason: "missing_session" } };
  }
  const secretKey = readStripeSecretKey(options.env);
  if (!secretKey && !options.stripe) {
    return { status: 503, body: { ok: false, reason: "no_key" } };
  }
  const stripe =
    options.stripe ??
    createStripeCheckoutClient({
      secretKey: secretKey as string,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  let session: StripeCheckoutSession;
  try {
    session = await stripe.retrieveSession(sessionId);
  } catch (err) {
    if (err instanceof StripeApiError && err.status === 404) {
      return { status: 404, body: { ok: false, reason: "not_found" } };
    }
    return { status: 502, body: { ok: false, reason: "stripe_error" } };
  }
  return { status: 200, body: { ok: true, order: orderSummaryFromSession(session) } };
}

/** Re-exported so callers can type the session params they pass around. */
export type { StripeSessionParams };
