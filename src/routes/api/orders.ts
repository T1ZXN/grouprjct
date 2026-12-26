/**
 * /api/orders — the /admin orders endpoint (TanStack Start server route).
 *
 *   GET                       → { ok, orders: [...] } (newest first)
 *   POST ?action=poll         → run the Stripe poll now
 *   POST ?action=delivered    → body { order_id, delivered }
 *
 * Requires the signed-in admin's Supabase access token (Authorization: Bearer)
 * and an ADMIN_EMAILS / VITE_ADMIN_EMAILS allow-list entry. The handler lives
 * in src/lib/order-export-http.ts; on the static Netlify export the same
 * handler is served by the bundled Netlify Function
 * (src/lib/order-export-netlify.ts → netlify/functions/orders.js).
 */
import { createFileRoute } from "@tanstack/react-router";
import { handleOrdersRequest } from "~/lib/order-export-http";

export const Route = createFileRoute("/api/orders")({
  server: {
    handlers: {
      GET: ({ request }) => handleOrdersRequest(request),
      POST: ({ request }) => handleOrdersRequest(request),
    },
  },
});
