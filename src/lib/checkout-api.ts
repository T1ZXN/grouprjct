/**
 * N2 Wheels — browser-side calls to the checkout v2 endpoint.
 *
 * Used by /checkout (create a session) and /order/thanks (verify one). The
 * caller NEVER sees a secret: these calls hit our own same-origin endpoint,
 * which holds STRIPE_SECRET_KEY server-side.
 *
 * Two endpoints are tried in order:
 *   1. `/api/checkout` — the TanStack Start route on the dev/Node server, and
 *      the `_redirects` rewrite on the static Netlify export;
 *   2. `/.netlify/functions/checkout` — the Netlify Function's own path, in
 *      case the rewrite isn't in force.
 * If neither answers with our JSON, the callers fall back to the existing
 * payment-link path (checkout never dead-ends).
 */
import type { BasketLine } from "~/lib/basket";
import type { OrderSummary } from "~/lib/checkout-service";
import type { FetchLike } from "~/lib/checkout-stripe-api";

/** One item of the POST body: the product id + quantity, never a price. */
export interface CheckoutSessionRequestItem {
  productId: string;
  qty: number;
  category?: string;
}

export type CheckoutSessionApiResult =
  | {
      ok: true;
      url: string;
      session_id: string;
      order_id: string;
      amount_total: number;
    }
  | { ok: false; fallback: true; url: string | null; reason: string }
  | { ok: false; fallback: false; error: string; status?: number };

export type VerifyApiResult =
  | { ok: true; order: OrderSummary }
  | { ok: false; reason: string };

export const CHECKOUT_API_ENDPOINTS = ["/api/checkout", "/.netlify/functions/checkout"];

/** Basket lines -> the `[{ productId, qty }]` body the endpoint expects. */
export function checkoutItemsFromLines(lines: BasketLine[]): CheckoutSessionRequestItem[] {
  return lines.map((l) => ({
    productId: l.id,
    qty: l.quantity,
    category: l.category,
  }));
}

function isCheckoutJson(value: unknown): boolean {
  return !!value && typeof value === "object" && typeof (value as { ok?: unknown }).ok === "boolean";
}

/**
 * Ask our server for an exact-amount Stripe Checkout Session. Returns the
 * endpoint's JSON, or null when no endpoint answered with our JSON (the caller
 * then keeps the existing payment-link path).
 */
export async function requestCheckoutSession(
  lines: BasketLine[],
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<CheckoutSessionApiResult | null> {
  if (lines.length === 0) return null;
  const body = JSON.stringify(checkoutItemsFromLines(lines));
  for (const endpoint of CHECKOUT_API_ENDPOINTS) {
    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body,
      });
      const data: unknown = await res.json();
      if (isCheckoutJson(data)) return data as CheckoutSessionApiResult;
    } catch {
      // Try the next endpoint; null at the end means "use the fallback path".
    }
  }
  return null;
}

/**
 * Ask the endpoint whether this server can create real Checkout Sessions
 * (a usable Stripe secret key is configured). Returns true/false, or null when
 * no endpoint answered — the page then keeps its build-config copy.
 */
export async function probeCheckoutAvailability(
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<boolean | null> {
  for (const endpoint of CHECKOUT_API_ENDPOINTS) {
    try {
      const res = await fetchImpl(`${endpoint}?probe=1`, {
        method: "GET",
        headers: { accept: "application/json" },
      });
      const data: unknown = await res.json();
      if (data && typeof data === "object" && "configured" in data) {
        return Boolean((data as { configured?: unknown }).configured);
      }
    } catch {
      // Try the next endpoint.
    }
  }
  return null;
}

/** Verify a Checkout Session for /order/thanks. Null when nothing answered. */
export async function verifyCheckoutSessionApi(
  sessionId: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<VerifyApiResult | null> {
  if (!sessionId) return null;
  const query = `?session_id=${encodeURIComponent(sessionId)}`;
  for (const endpoint of CHECKOUT_API_ENDPOINTS) {
    try {
      const res = await fetchImpl(`${endpoint}${query}`, {
        method: "GET",
        headers: { accept: "application/json" },
      });
      const data: unknown = await res.json();
      if (isCheckoutJson(data)) return data as VerifyApiResult;
    } catch {
      // Try the next endpoint.
    }
  }
  return null;
}
