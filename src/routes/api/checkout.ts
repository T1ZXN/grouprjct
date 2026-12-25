/**
 * /api/checkout — the checkout v2 server route (TanStack Start).
 *
 *   POST  body `[{ productId, qty }]` → creates an exact-amount Stripe Checkout
 *         Session and answers `{ ok: true, url, … }` (the client redirects), or
 *         `{ ok: false, fallback: true, … }` when no secret key is configured
 *         or Stripe creation fails (the client then keeps the payment-link path).
 *   GET   ?session_id=cs_… → verifies the session server-side and returns the
 *         real order summary for /order/thanks.
 *
 * The handler lives in src/lib/checkout-http.ts; on the static Netlify export
 * the same handler is served by the bundled Netlify Function
 * (src/lib/checkout-netlify.ts → netlify/functions/checkout.js).
 */
import { createFileRoute } from "@tanstack/react-router";
import { handleCheckoutRequest } from "~/lib/checkout-http";

export const Route = createFileRoute("/api/checkout")({
  server: {
    handlers: {
      POST: ({ request }) => handleCheckoutRequest(request),
      GET: ({ request }) => handleCheckoutRequest(request),
    },
  },
});
