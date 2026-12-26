/**
 * N2 Wheels — Netlify Function adapter for the /admin ORDERS endpoint.
 *
 * Same pattern as the checkout function: `export-netlify.ts` bundles THIS
 * module (via scripts/orders-function-entry.ts) into
 * dist-netlify/netlify/functions/orders.js, and the export's `_redirects`
 * rewrites `/api/orders` to it. The function speaks Netlify's classic
 * (event, context) -> { statusCode, headers, body } contract and delegates to
 * the shared Fetch handler (src/lib/order-export-http.ts), so the dev-server
 * route and the deployed function run identical code.
 *
 * Nothing secret is inlined: the function reads SUPABASE_SERVICE_ROLE_KEY and
 * the admin allow-list from the Netlify runtime environment per request.
 */
import { handleOrdersRequest } from "~/lib/order-export-http";
import type { HandleOrdersOptions } from "~/lib/order-export-http";

/** The subset of a Netlify function event this adapter reads. */
export interface NetlifyOrdersEvent {
  httpMethod?: string;
  rawUrl?: string;
  path?: string;
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
}

export interface NetlifyOrdersResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const DEFAULT_ORDERS_URL = "https://n2wheels.co.uk/api/orders";

/** Build a Fetch Request from a Netlify event (method, headers, body, query). */
export function ordersRequestFromNetlifyEvent(event: NetlifyOrdersEvent): Request {
  const method = (event.httpMethod ?? "GET").toUpperCase();
  let url = event.rawUrl || "";
  if (url === "") {
    url = `https://n2wheels.co.uk${event.path ?? "/api/orders"}`;
    const qs = event.queryStringParameters ?? {};
    const pairs = Object.keys(qs)
      .filter((k) => typeof qs[k] === "string")
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(qs[k]))}`);
    if (pairs.length) url += `?${pairs.join("&")}`;
  }
  if (url === "") url = DEFAULT_ORDERS_URL;

  const headers = new Headers();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (typeof value === "string") headers.set(key, value);
  }

  let body: string | undefined;
  if (method !== "GET" && method !== "HEAD" && typeof event.body === "string") {
    body = event.isBase64Encoded
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body;
  }

  return new Request(url, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

/** Netlify entry point: event -> { statusCode, headers, body }. */
export async function handler(
  event: NetlifyOrdersEvent,
  _context?: unknown,
  options: HandleOrdersOptions = {},
): Promise<NetlifyOrdersResult> {
  const response = await handleOrdersRequest(ordersRequestFromNetlifyEvent(event), options);
  const body = await response.text();
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return { statusCode: response.status, headers, body };
}
