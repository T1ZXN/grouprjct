/**
 * N2 Wheels — the SCHEDULED order-capture function (Netlify, every 10 minutes).
 *
 * `export-netlify.ts` bundles this module (via
 * scripts/orders-poll-function-entry.ts) into
 * dist-netlify/netlify/functions/orders-poll.js, and the schedule is declared
 * in netlify.toml (functions."orders-poll" schedule: every 10 minutes).
 *
 * Each run calls `pollPaidOrders` (src/lib/order-export-service.ts): list PAID
 * Stripe Checkout Sessions since the cursor, store any new one in public.orders
 * with its 12-column supplier CSV, skip sessions already stored. It reads
 * STRIPE_SECRET_KEY and SUPABASE_SERVICE_ROLE_KEY from the Netlify runtime
 * environment — nothing secret is inlined, logged or returned.
 *
 * Netlify invokes a scheduled function with a synthetic event (not an HTTP
 * request); the return value is ignored, so the run's report is logged as one
 * short JSON line and returned for manual invocations/tests.
 */
import { pollPaidOrders } from "~/lib/order-export-service";
import type { PollOptions, PollResult } from "~/lib/order-export-service";

/** The summary line logged after each run (never contains any secret). */
export function pollLogLine(report: PollResult): string {
  if (!report.ok) return `[orders-poll] skipped: ${report.reason} — ${report.message}`;
  return `[orders-poll] since=${report.since} scanned=${report.scanned} paid=${report.paid} skipped=${report.skipped} new=${report.new_orders} errors=${report.errors.length}`;
}

/** Run one poll (the scheduled entry point delegates here; also unit-tested). */
export async function runOrderPoll(options: PollOptions = { env: {} }): Promise<PollResult> {
  const report = await pollPaidOrders(options);
  try {
    console.log(pollLogLine(report));
  } catch {
    // logging must never fail the run
  }
  return report;
}

/** Netlify scheduled entry point: (event, context) -> { statusCode, body }. */
export async function handler(
  _event?: unknown,
  _context?: unknown,
  options?: PollOptions,
): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const env =
    options?.env ?? (typeof process !== "undefined" && process.env ? process.env : {});
  const report = await runOrderPoll({ ...(options ?? {}), env });
  return {
    statusCode: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    body: JSON.stringify(report),
  };
}
