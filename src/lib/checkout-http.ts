/**
 * N2 Wheels — the platform-neutral HTTP face of the checkout endpoint.
 *
 * One function, `handleCheckoutRequest(request)`, wraps the checkout service
 * (src/lib/checkout-service.ts) as a standard Fetch `Request -> Response`. Both
 * server entry points are thin adapters over it:
 *   • src/routes/api/checkout.ts  — TanStack Start server route (dev server)
 *   • src/lib/checkout-netlify.ts — Netlify Function (static Netlify export)
 *
 *   POST /api/checkout               body `[{ productId, qty }]` → `{ url }` or
 *                                    `{ ok: false, fallback: true, … }` (the UI
 *                                    then keeps the payment-link path)
 *   GET  /api/checkout?session_id=…  → the verified order summary for
 *                                    /order/thanks
 *
 * Secrets are read from the runtime environment here (`STRIPE_SECRET_KEY`) and
 * only ever handed to the Stripe client — no response body, header or log line
 * produced by this module contains the key.
 */
import { createCheckout, verifyCheckoutSession } from "~/lib/checkout-service";
import type { CheckoutHttpResult, CreateCheckoutResponse, VerifyCheckoutResponse } from "~/lib/checkout-service";
import type { CatalogueItem } from "~/lib/checkout-session";
import { readStripeSecretKey } from "~/lib/checkout-stripe-api";
import type { EnvBag, FetchLike, StripeCheckoutClient } from "~/lib/checkout-stripe-api";

/** JSON response with the headers the checkout endpoint always sends. */
export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/** Runtime environment (process.env on the server; {} when unavailable). */
export function runtimeEnv(): EnvBag {
  if (typeof process !== "undefined" && process.env) return process.env;
  return {};
}

export interface HandleCheckoutOptions {
  /** Env override (tests). Defaults to process.env. */
  env?: EnvBag;
  /** Transport override (tests). Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Clock override (tests). */
  now?: Date;
  /** Catalogue override (tests). */
  catalogue?: CatalogueItem[];
  /** Stripe client override (tests). */
  stripe?: StripeCheckoutClient;
}

/** Handle one checkout API request (POST create / GET verify). Never throws. */
export async function handleCheckoutRequest(
  request: Request,
  options: HandleCheckoutOptions = {},
): Promise<Response> {
  const env = options.env ?? runtimeEnv();
  const method = request.method.toUpperCase();

  if (method === "POST") {
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      const body: CreateCheckoutResponse = {
        ok: false,
        fallback: false,
        error: "invalid_body",
        status: 400,
      };
      return jsonResponse(400, body);
    }
    let result: CheckoutHttpResult<CreateCheckoutResponse>;
    try {
      result = await createCheckout({
        rawBody,
        env,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.catalogue ? { catalogue: options.catalogue } : {}),
        ...(options.stripe ? { stripe: options.stripe } : {}),
      });
    } catch {
      // Belt and braces: the service should never throw, but a dead end is
      // never acceptable — fall back to the payment link instead.
      result = {
        status: 200,
        body: {
          ok: false,
          fallback: true,
          url: null,
          reason: "stripe_error",
        },
      };
    }
    return jsonResponse(result.status, result.body);
  }

  if (method === "GET" || method === "HEAD") {
    const url = new URL(request.url);
    // Availability probe for /checkout: is a usable Stripe key present on this
    // server? Reveals only a boolean — never the key or any part of it.
    if (url.searchParams.has("probe")) {
      return jsonResponse(200, {
        ok: true,
        configured: Boolean(readStripeSecretKey(env)) || Boolean(options.stripe),
      });
    }
    const sessionId = url.searchParams.get("session_id");
    let result: CheckoutHttpResult<VerifyCheckoutResponse>;
    try {
      result = await verifyCheckoutSession({
        sessionId,
        env,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.stripe ? { stripe: options.stripe } : {}),
      });
    } catch {
      result = { status: 502, body: { ok: false, reason: "stripe_error" } };
    }
    return jsonResponse(result.status, result.body);
  }

  return jsonResponse(405, { ok: false, error: "method_not_allowed" });
}
