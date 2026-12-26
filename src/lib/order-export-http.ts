/**
 * N2 Wheels — the HTTP face of the /admin ORDERS endpoint.
 *
 * One handler, `handleOrdersRequest(request)`, wraps the order store + the poll
 * as a standard Fetch `Request -> Response`. Two thin adapters sit on top:
 *   • src/routes/api/orders.ts             — TanStack Start server route (dev)
 *   • src/lib/order-export-netlify.ts      — Netlify Function (static export)
 *
 *   GET  /api/orders                       → { ok, orders: [...] } (newest first)
 *   POST /api/orders?action=poll           → run the Stripe poll now
 *   POST /api/orders?action=delivered      → body { order_id, delivered }
 *
 * AUTH: every call needs the signed-in admin's Supabase access token
 * (`Authorization: Bearer <access_token>`). The token is verified against
 * Supabase Auth and the account's email must be on the ADMIN allow-list
 * (ADMIN_EMAILS / VITE_ADMIN_EMAILS). With no allow-list configured the
 * endpoint refuses rather than exposing customer order data to any account.
 *
 * The service-role key is used here (server-side only) and never returned.
 */
import { jsonResponse, runtimeEnv } from "~/lib/checkout-http";
import type { EnvBag, FetchLike } from "~/lib/checkout-stripe-api";
import { readSupabaseConfig } from "~/lib/checkout-catalogue";
import { ADMIN_ALLOW_LIST_ENV, ADMIN_ALLOW_LIST_ENV_SERVER, ADMIN_NO_ACCESS_MSG, parseEmailList } from "~/lib/adminAccess";
import { createOrdersStore, readOrdersStoreConfig } from "~/lib/order-export-store";
import type { OrderExportStore } from "~/lib/order-export-store";
import { pollPaidOrders } from "~/lib/order-export-service";
import type { PollResult } from "~/lib/order-export-service";

export interface HandleOrdersOptions {
  env?: EnvBag;
  fetchImpl?: FetchLike;
  now?: Date;
  /** Store override (tests); defaults to the Supabase REST store. */
  store?: OrderExportStore;
  /** Poll override (tests); defaults to pollPaidOrders with the runtime env. */
  poll?: () => Promise<PollResult>;
}

export type OrdersAdminAuth =
  | { ok: true; email: string }
  | { ok: false; status: number; error: string; message: string };

/** Read the admin allow-list from the RUNTIME env (server-side mirror). */
export function readRuntimeAdminAllowList(env: EnvBag): string[] {
  const raw = env[ADMIN_ALLOW_LIST_ENV] || env[ADMIN_ALLOW_LIST_ENV_SERVER] || "";
  return parseEmailList(raw);
}

/**
 * Verify the caller's Supabase access token and check the account is an admin.
 * Never throws; every failure is an honest status + message.
 */
export async function authorizeOrdersAdmin(
  request: Request,
  env: EnvBag,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<OrdersAdminAuth> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (token === "") {
    return {
      ok: false,
      status: 401,
      error: "not_signed_in",
      message: "Sign in with the admin account to see orders.",
    };
  }
  const allowList = readRuntimeAdminAllowList(env);
  if (allowList.length === 0) {
    return {
      ok: false,
      status: 403,
      error: "admin_allow_list_not_set",
      message:
        "Orders are limited to the admin email allow-list. Set VITE_ADMIN_EMAILS (comma-separated admin email addresses) in the site's environment variables, then sign in again.",
    };
  }
  const config = readSupabaseConfig(env);
  if (!config) {
    return {
      ok: false,
      status: 503,
      error: "supabase_not_configured",
      message: "Orders need the Supabase URL and anon key in this environment to verify the signed-in account.",
    };
  }
  let email = "";
  try {
    const res = await fetchImpl(`${config.url}/auth/v1/user`, {
      method: "GET",
      headers: {
        apikey: config.anonKey,
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });
    if (res.ok) {
      const user: unknown = await res.json();
      if (user && typeof user === "object") {
        const e = (user as { email?: unknown }).email;
        if (typeof e === "string") email = e.trim().toLowerCase();
      }
    }
  } catch {
    email = "";
  }
  if (email === "") {
    return {
      ok: false,
      status: 401,
      error: "invalid_session",
      message: "Your sign-in session could not be verified — sign in again and retry.",
    };
  }
  if (!allowList.includes(email)) {
    return { ok: false, status: 403, error: "not_admin", message: ADMIN_NO_ACCESS_MSG };
  }
  return { ok: true, email };
}

function fail(status: number, error: string, message: string): Response {
  return jsonResponse(status, { ok: false, error, message });
}

/** Handle one /api/orders request. Never throws. */
export async function handleOrdersRequest(
  request: Request,
  options: HandleOrdersOptions = {},
): Promise<Response> {
  const env = options.env ?? runtimeEnv();
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const method = request.method.toUpperCase();
  const url = new URL(request.url);

  const auth = await authorizeOrdersAdmin(request, env, fetchImpl);
  if (!auth.ok) return fail(auth.status, auth.error, auth.message);

  const store =
    options.store ??
    (() => {
      const config = readOrdersStoreConfig(env);
      return config ? createOrdersStore(config, fetchImpl) : null;
    })();
  if (!store) {
    return fail(
      503,
      "no_supabase_service_key",
      "SUPABASE_SERVICE_ROLE_KEY (and the Supabase URL) are not set in this environment — orders can't be read or stored yet.",
    );
  }

  const action = (url.searchParams.get("action") ?? "").toLowerCase();

  if (method === "GET" || method === "HEAD") {
    const list = await store.listOrders();
    if (list.error) return fail(502, "orders_unreadable", list.error);
    return jsonResponse(200, { ok: true, orders: list.orders });
  }

  if (method === "POST") {
    if (action === "poll") {
      let report: PollResult;
      try {
        report =
          options.poll !== undefined
            ? await options.poll()
            : await pollPaidOrders({
                env,
                fetchImpl,
                ...(options.now ? { now: options.now } : {}),
                store,
              });
      } catch {
        return fail(502, "poll_failed", "The Stripe poll failed unexpectedly — try again in a minute.");
      }
      if (!report.ok) return jsonResponse(200, { ok: false, reason: report.reason, message: report.message });
      return jsonResponse(200, { ok: true, report });
    }

    if (action === "delivered") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return fail(400, "invalid_body", "Expected a JSON body { order_id, delivered }.");
      }
      const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const orderId = typeof rec.order_id === "string" ? rec.order_id.trim() : "";
      const delivered = rec.delivered === true;
      if (orderId === "") return fail(400, "missing_order_id", "No order reference was sent.");
      const res = await store.setDelivered(orderId, delivered);
      if (!res.ok) return fail(502, "write_failed", res.error ?? "Could not update the order.");
      return jsonResponse(200, { ok: true, order_id: orderId, delivered });
    }

    return fail(400, "unknown_action", "Unknown action — use ?action=poll or ?action=delivered.");
  }

  return fail(405, "method_not_allowed", "Method not allowed.");
}
