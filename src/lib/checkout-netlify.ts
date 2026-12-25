/**
 * N2 Wheels — Netlify Function adapter for the checkout endpoint.
 *
 * The public site is a static Netlify export with no Node server, so the
 * checkout API is a Netlify Function — the same pattern as the reg-lookup
 * proxy. `export-netlify.ts` bundles THIS module (via
 * scripts/checkout-function-entry.ts) into
 * dist-netlify/netlify/functions/checkout.js, and the export's `_redirects`
 * rewrites `/api/checkout` to it.
 *
 * The Stripe secret key is NOT inlined into the bundle: the function reads
 * `STRIPE_SECRET_KEY` from the Netlify function runtime environment on each
 * request (the owner saves it in Netlify env vars). With no key the endpoint
 * answers the fallback flag and the UI keeps the payment-link path.
 *
 * The handler speaks Netlify's classic (event, context) -> { statusCode,
 * headers, body } contract and delegates everything to the shared Fetch-based
 * handler (src/lib/checkout-http.ts), so the dev-server route and the deployed
 * function run identical code.
 */
import { handleCheckoutRequest } from "~/lib/checkout-http";
import type { HandleCheckoutOptions } from "~/lib/checkout-http";

/** The subset of a Netlify function event this adapter reads. */
export interface NetlifyEvent {
  httpMethod?: string;
  rawUrl?: string;
  path?: string;
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
}

export interface NetlifyResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const DEFAULT_URL = "https://n2wheels.co.uk/api/checkout";

/** Build a Fetch Request from a Netlify event (method, headers, body, query). */
export function requestFromNetlifyEvent(event: NetlifyEvent): Request {
  const method = (event.httpMethod ?? "GET").toUpperCase();
  let url = event.rawUrl || "";
  if (url === "") {
    url = `https://n2wheels.co.uk${event.path ?? "/api/checkout"}`;
    const qs = event.queryStringParameters ?? {};
    const pairs = Object.keys(qs)
      .filter((k) => typeof qs[k] === "string")
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(qs[k]))}`);
    if (pairs.length) url += `?${pairs.join("&")}`;
  }
  if (url === "") url = DEFAULT_URL;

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
  event: NetlifyEvent,
  _context?: unknown,
  options: HandleCheckoutOptions = {},
): Promise<NetlifyResult> {
  const response = await handleCheckoutRequest(requestFromNetlifyEvent(event), options);
  const body = await response.text();
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return { statusCode: response.status, headers, body };
}
