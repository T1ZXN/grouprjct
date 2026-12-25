/**
 * N2 Wheels — minimal Stripe Checkout API client (server-side only).
 *
 * No Stripe SDK: the three calls the site needs (create a Checkout Session,
 * retrieve one, and nothing else) go over plain `fetch` to Stripe's REST API
 * with the SECRET key in the Authorization header. That keeps the Netlify
 * function a small self-contained bundle and makes the whole client stubbable
 * in tests (scripts/checkout-session.test.ts injects a fake `fetchImpl`).
 *
 * THE SECRET KEY NEVER LEAVES THIS MODULE'S REQUEST HEADER:
 *   • it is read at runtime from the environment (`STRIPE_SECRET_KEY`) by the
 *     server handler — never inlined into a build, never in client code;
 *   • it is never logged, never echoed in an error message and never returned
 *     in any response body (the tests assert the key string is absent from
 *     every error/response the endpoint can produce);
 *   • a publishable key (`pk_…`) or empty value counts as "no key", so the
 *     endpoint falls back to the configured payment link instead of failing.
 */
import { toStripeForm } from "~/lib/checkout-session";
import type { StripeSessionParams } from "~/lib/checkout-session";

/** The subset of the Fetch API this module uses (injected in tests). */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Environment bag (process.env in the server handlers; a plain object in tests). */
export type EnvBag = Record<string, string | undefined>;

/** Env var holding the Stripe secret key (Netlify function runtime only). */
export const STRIPE_SECRET_KEY_ENV = "STRIPE_SECRET_KEY";
/** The build-time payment link that is the fallback when Stripe is unavailable. */
export const FALLBACK_CHECKOUT_URL_ENV = "VITE_CHECKOUT_URL";

export const STRIPE_API_BASE_URL = "https://api.stripe.com/v1";

/** A line item as Stripe returns it on a Checkout Session (retrieve with expand). */
export interface StripeSessionLineItem {
  id?: string;
  description?: string | null;
  quantity?: number | null;
  amount_total?: number | null;
  amount_subtotal?: number | null;
  currency?: string | null;
  price?:
    | {
        product?: { name?: string | null } | string | null;
      }
    | string
    | null;
}

/** The parts of a Stripe Checkout Session object the site reads. */
export interface StripeCheckoutSession {
  id: string;
  url?: string | null;
  status?: string | null;
  payment_status?: string | null;
  amount_total?: number | null;
  amount_subtotal?: number | null;
  currency?: string | null;
  customer_details?: { email?: string | null; name?: string | null } | null;
  metadata?: Record<string, string> | null;
  line_items?: { data?: StripeSessionLineItem[] } | null;
}

/** The Stripe operations the checkout service depends on (stubbed in tests). */
export interface StripeCheckoutClient {
  createSession(params: StripeSessionParams): Promise<StripeCheckoutSession>;
  retrieveSession(sessionId: string): Promise<StripeCheckoutSession>;
}

/** An honest Stripe API failure: HTTP status + Stripe's message, never the key. */
export class StripeApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "StripeApiError";
    this.status = status;
    this.code = code;
  }
}

/** True for a usable secret key (Stripe secret or restricted key). */
export function isUsableSecretKey(value: string | undefined | null): boolean {
  const key = typeof value === "string" ? value.trim() : "";
  return key.startsWith("sk_") || key.startsWith("rk_");
}

/** Read `STRIPE_SECRET_KEY` from an env bag; undefined when absent/unusable. */
export function readStripeSecretKey(env: EnvBag): string | undefined {
  const raw = env[STRIPE_SECRET_KEY_ENV];
  const key = typeof raw === "string" ? raw.trim() : "";
  return isUsableSecretKey(key) ? key : undefined;
}

/** Read the fallback payment link (`VITE_CHECKOUT_URL`) from an env bag. */
export function readFallbackCheckoutUrl(env: EnvBag): string | undefined {
  const raw = env[FALLBACK_CHECKOUT_URL_ENV];
  const url = typeof raw === "string" ? raw.trim() : "";
  return url === "" ? undefined : url;
}

/** Stripe error payload -> a message that is safe to log/show (no key). */
function stripeErrorMessage(body: unknown, status: number): { message: string; code?: string } {
  const err =
    body && typeof body === "object" && "error" in body
      ? (body as { error?: unknown }).error
      : undefined;
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; code?: unknown; type?: unknown };
    const message =
      typeof e.message === "string" && e.message.trim() !== ""
        ? e.message.trim()
        : `Stripe API error (HTTP ${status})`;
    const code = typeof e.code === "string" ? e.code : undefined;
    return { message, code };
  }
  return { message: `Stripe API error (HTTP ${status})` };
}

/**
 * Build the Stripe client for a secret key. `fetchImpl` is injectable so tests
 * run against a stubbed Stripe with no network.
 */
export function createStripeCheckoutClient(options: {
  secretKey: string;
  fetchImpl?: FetchLike;
  apiBaseUrl?: string;
  timeoutMs?: number;
}): StripeCheckoutClient {
  const secretKey = options.secretKey;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const apiBaseUrl = (options.apiBaseUrl ?? STRIPE_API_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 15000;

  async function request(
    path: string,
    init: { method: "GET" | "POST"; body?: string },
  ): Promise<StripeCheckoutSession> {
    const controller =
      typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), timeoutMs)
      : null;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${secretKey}`,
        Accept: "application/json",
      };
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/x-www-form-urlencoded";
      }
      const res = await fetchImpl(`${apiBaseUrl}${path}`, {
        method: init.method,
        headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const text = await res.text();
      let parsed: unknown = undefined;
      try {
        parsed = text === "" ? undefined : JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      if (!res.ok) {
        const { message, code } = stripeErrorMessage(parsed, res.status);
        throw new StripeApiError(message, res.status, code);
      }
      if (!parsed || typeof parsed !== "object") {
        throw new StripeApiError("Stripe returned a response we could not read.", 502);
      }
      return parsed as StripeCheckoutSession;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    async createSession(params: StripeSessionParams): Promise<StripeCheckoutSession> {
      return request("/checkout/sessions", {
        method: "POST",
        body: toStripeForm(params),
      });
    },
    async retrieveSession(sessionId: string): Promise<StripeCheckoutSession> {
      return request(
        `/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=line_items`,
        { method: "GET" },
      );
    },
  };
}
