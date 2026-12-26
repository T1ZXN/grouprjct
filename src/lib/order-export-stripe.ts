/**
 * N2 Wheels — ORDER EXPORT: list PAID Stripe Checkout Sessions (server-only).
 *
 * The scheduled poll's read side. A separate client from the checkout one
 * (src/lib/checkout-stripe-api.ts) so the checkout tests' stub is untouched:
 * this one only LISTS sessions (`GET /v1/checkout/sessions`) with
 * `status=complete&payment_status=paid&created[gte]=…`, newest first, following
 * `has_more` with `starting_after`.
 *
 * The secret key is read at runtime from STRIPE_SECRET_KEY (Netlify function
 * env), sent only in the Authorization header and never logged or returned.
 */
import { STRIPE_API_BASE_URL, StripeApiError } from "~/lib/checkout-stripe-api";
import type { FetchLike } from "~/lib/checkout-stripe-api";
import type { PaidSessionLike } from "~/lib/order-export";

/** Page size Stripe allows for the sessions list (max 100). */
export const STRIPE_LIST_PAGE_SIZE = 100;
/** Hard cap on pages followed in one poll (1000 sessions). */
export const STRIPE_LIST_MAX_PAGES = 10;

/** The one Stripe operation the poll needs (stubbed in tests). */
export interface StripeOrderClient {
  /** Every PAID, complete Checkout Session created at/after `createdGteSeconds`. */
  listPaidSessions(createdGteSeconds: number): Promise<PaidSessionLike[]>;
}

interface StripeSessionListResponse {
  data?: unknown;
  has_more?: unknown;
}

/**
 * Build the list client for a secret key. `fetchImpl` is injectable so the
 * poll tests run against a stubbed Stripe with no network.
 */
export function createStripeOrderClient(options: {
  secretKey: string;
  fetchImpl?: FetchLike;
  apiBaseUrl?: string;
  timeoutMs?: number;
}): StripeOrderClient {
  const secretKey = options.secretKey;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const apiBaseUrl = (options.apiBaseUrl ?? STRIPE_API_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 15000;

  async function listPage(
    createdGteSeconds: number,
    startingAfter: string | null,
  ): Promise<{ data: PaidSessionLike[]; hasMore: boolean }> {
    const params = new URLSearchParams();
    params.set("status", "complete");
    params.set("payment_status", "paid");
    params.set("created[gte]", String(Math.max(0, Math.floor(createdGteSeconds))));
    params.set("limit", String(STRIPE_LIST_PAGE_SIZE));
    if (startingAfter) params.set("starting_after", startingAfter);

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(`${apiBaseUrl}/checkout/sessions?${params.toString()}`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${secretKey}`,
          Accept: "application/json",
        },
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
        const body =
          parsed && typeof parsed === "object" && "error" in parsed
            ? (parsed as { error?: { message?: unknown; code?: unknown } }).error
            : undefined;
        const message =
          body && typeof body.message === "string" && body.message.trim() !== ""
            ? body.message.trim()
            : `Stripe API error (HTTP ${res.status})`;
        const code = body && typeof body.code === "string" ? body.code : undefined;
        throw new StripeApiError(message, res.status, code);
      }
      if (!parsed || typeof parsed !== "object") {
        throw new StripeApiError("Stripe returned a session list we could not read.", 502);
      }
      const body = parsed as StripeSessionListResponse;
      const data = Array.isArray(body.data)
        ? (body.data as PaidSessionLike[]).filter(
            (s) => s && typeof s === "object" && typeof s.id === "string" && s.id !== "",
          )
        : [];
      return { data, hasMore: body.has_more === true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    async listPaidSessions(createdGteSeconds: number): Promise<PaidSessionLike[]> {
      const out: PaidSessionLike[] = [];
      let startingAfter: string | null = null;
      for (let page = 0; page < STRIPE_LIST_MAX_PAGES; page++) {
        const { data, hasMore } = await listPage(createdGteSeconds, startingAfter);
        out.push(...data);
        if (!hasMore || data.length === 0) break;
        startingAfter = data[data.length - 1].id;
      }
      return out;
    },
  };
}
