/**
 * N2 Wheels — ORDER EXPORT: the poll (paid Stripe sessions → stored orders).
 *
 * The one orchestration both server entry points call:
 *   • src/lib/order-poll-netlify.ts  — the Netlify SCHEDULED function
 *     (netlify/functions/orders-poll.js, every 10 minutes)
 *   • src/lib/order-export-http.ts   — POST /api/orders?action=poll, the
 *     owner's "Check Stripe now" button in /admin
 *
 * CURSOR: the newest order already stored (public.orders.created_at) minus a
 * 1-hour overlap window, so a late-arriving or missed session is still picked
 * up on the next run and a long outage cannot open a gap. With no orders yet
 * it looks back ORDER_POLL_LOOKBACK_DAYS (default 7).
 *
 * IDEMPOTENCY: the session_id is UNIQUE in public.orders and the insert uses
 * PostgREST `resolution=ignore-duplicates`, and already-stored session ids are
 * skipped before any CSV is built — polling the same session twice (or two
 * runs racing) yields ONE order and ONE CSV.
 */
import { orderFromSession } from "~/lib/order-export";
import type { OrderExportProduct, OrderRecord, PaidSessionLike } from "~/lib/order-export";
import { readOrdersStoreConfig, createOrdersStore } from "~/lib/order-export-store";
import type { OrderExportStore } from "~/lib/order-export-store";
import { createStripeOrderClient } from "~/lib/order-export-stripe";
import type { StripeOrderClient } from "~/lib/order-export-stripe";
import { readStripeSecretKey } from "~/lib/checkout-stripe-api";
import type { EnvBag, FetchLike } from "~/lib/checkout-stripe-api";
import type { PricingSettings } from "~/lib/pricing";

/** Overlap window re-scanned on every poll (covers clock skew + late events). */
export const POLL_OVERLAP_MS = 60 * 60 * 1000;
/** How far back the very first poll looks when there are no stored orders. */
export const DEFAULT_LOOKBACK_DAYS = 7;
/** Env var overriding the first-poll lookback (days). */
export const POLL_LOOKBACK_ENV = "ORDER_POLL_LOOKBACK_DAYS";

/** The Stripe session list's created[gte] cursor for this poll. */
export function resolvePollSince(
  lastOrderCreatedAt: string | null,
  now: Date = new Date(),
  lookbackDays: number = DEFAULT_LOOKBACK_DAYS,
): Date {
  const lookback = Number.isFinite(lookbackDays) && lookbackDays > 0 ? lookbackDays : DEFAULT_LOOKBACK_DAYS;
  const fallback = new Date(now.getTime() - lookback * 24 * 60 * 60 * 1000);
  if (!lastOrderCreatedAt) return fallback;
  const last = Date.parse(lastOrderCreatedAt);
  if (!Number.isFinite(last)) return fallback;
  // The stored order minus the overlap. If the poll was down for a long time
  // this is earlier than the lookback window, which is exactly what lets the
  // next run catch up on every session paid in between.
  return new Date(last - POLL_OVERLAP_MS);
}

/** Read ORDER_POLL_LOOKBACK_DAYS from an env bag (default 7). */
export function readLookbackDays(env: EnvBag): number {
  const raw = env[POLL_LOOKBACK_ENV];
  const n = typeof raw === "string" ? Number(raw.trim()) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LOOKBACK_DAYS;
}

/** A session is an order only when Stripe says the money arrived. */
export function isPaidSession(session: PaidSessionLike): boolean {
  if (session.payment_status !== "paid") return false;
  const status = typeof session.status === "string" ? session.status : "";
  return status === "" || status === "complete";
}

export interface PolledOrderSummary {
  order_id: string;
  session_id: string;
  status: OrderRecord["status"];
  csv: boolean;
  warnings: number;
}

export type PollResult =
  | {
      ok: true;
      /** created[gte] cursor this poll scanned from (ISO). */
      since: string;
      /** Sessions Stripe returned in the window. */
      scanned: number;
      /** Of those, the ones actually paid. */
      paid: number;
      /** Already stored before this run (skipped — idempotent). */
      skipped: number;
      /** Newly stored by this run. */
      new_orders: number;
      orders: PolledOrderSummary[];
      errors: string[];
    }
  | {
      ok: false;
      reason: "no_stripe_key" | "no_supabase_service_key" | "stripe_error";
      message: string;
    };

export interface PollOptions {
  env: EnvBag;
  fetchImpl?: FetchLike;
  now?: Date;
  stripe?: StripeOrderClient;
  store?: OrderExportStore;
  products?: OrderExportProduct[];
  settings?: PricingSettings;
}

/**
 * Poll Stripe for paid Checkout Sessions created since the cursor, store each
 * new one (with its supplier CSV) in public.orders. Never throws.
 */
export async function pollPaidOrders(options: PollOptions): Promise<PollResult> {
  const env = options.env;
  const now = options.now ?? new Date();

  const secretKey = readStripeSecretKey(env);
  if (!secretKey && !options.stripe) {
    return {
      ok: false,
      reason: "no_stripe_key",
      message: "STRIPE_SECRET_KEY is not set in this environment — nothing can be polled.",
    };
  }

  const storeConfig = readOrdersStoreConfig(env);
  const store =
    options.store ??
    (storeConfig
      ? createOrdersStore(storeConfig, options.fetchImpl)
      : null);
  if (!store) {
    return {
      ok: false,
      reason: "no_supabase_service_key",
      message:
        "SUPABASE_SERVICE_ROLE_KEY (and the Supabase URL) are not set in this environment — paid orders cannot be stored yet.",
    };
  }

  const stripe =
    options.stripe ??
    createStripeOrderClient({
      secretKey: secretKey as string,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

  let lastCreatedAt: string | null = null;
  try {
    lastCreatedAt = await store.lastOrderCreatedAt();
  } catch {
    lastCreatedAt = null;
  }
  const since = resolvePollSince(lastCreatedAt, now, readLookbackDays(env));

  let sessions: PaidSessionLike[];
  try {
    sessions = await stripe.listPaidSessions(Math.floor(since.getTime() / 1000));
  } catch (err) {
    return {
      ok: false,
      reason: "stripe_error",
      message: err instanceof Error ? err.message : "Stripe session list failed.",
    };
  }

  const paid = sessions.filter(isPaidSession);
  const paidIds = paid.map((s) => s.id);
  let recorded = new Set<string>();
  try {
    recorded = await store.existingSessionIds(paidIds);
  } catch {
    recorded = new Set();
  }

  const fresh = paid
    .filter((s) => !recorded.has(s.id))
    .sort((a, b) => (a.created ?? 0) - (b.created ?? 0));

  const errors: string[] = [];
  const summaries: PolledOrderSummary[] = [];
  if (fresh.length > 0) {
    let products: OrderExportProduct[] = options.products ?? [];
    if (!options.products) {
      try {
        products = await store.loadProducts();
      } catch {
        products = [];
        errors.push("Could not read public.products — supplier item codes and unit costs may be blank.");
      }
    }
    for (const session of fresh) {
      let order: OrderRecord;
      try {
        order = orderFromSession(session, {
          products,
          ...(options.settings ? { settings: options.settings } : {}),
          now,
        });
      } catch (err) {
        errors.push(
          `Could not build order for ${session.id}: ${err instanceof Error ? err.message : "unknown error"}`,
        );
        continue;
      }
      try {
        const res = await store.insertOrder(order);
        if (res.error) {
          errors.push(`Could not store order ${order.order_id} (${order.session_id}): ${res.error}`);
          continue;
        }
        if (res.inserted) {
          summaries.push({
            order_id: order.order_id,
            session_id: order.session_id,
            status: order.status,
            csv: order.supplier_csv !== null,
            warnings: order.warnings.length,
          });
        }
      } catch (err) {
        errors.push(
          `Could not store order ${order.order_id}: ${err instanceof Error ? err.message : "unknown error"}`,
        );
      }
    }
  }

  return {
    ok: true,
    since: since.toISOString(),
    scanned: sessions.length,
    paid: paid.length,
    skipped: paid.length - fresh.length,
    new_orders: summaries.length,
    orders: summaries,
    errors,
  };
}
