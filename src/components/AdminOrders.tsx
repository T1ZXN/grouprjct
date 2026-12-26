/**
 * AdminOrders — the /admin → Orders section.
 *
 * Shows every paid Stripe order the scheduled poll has captured (public.orders)
 * and the finished 12-column supplier CSV for each one, with:
 *   • "Check Stripe now" — runs the same poll the 10-minute schedule runs;
 *   • Download / Copy the supplier CSV (one file per order);
 *   • "Delivered to supplier" — a manual tick for when the CSV has been handed
 *     over (for now: dropped in the supplier portal / VPS orders/ folder).
 *
 * The browser never talks to Supabase directly for orders (RLS gives the anon
 * key nothing). It calls /api/orders with the signed-in admin's access token;
 * the server checks the token and the admin allow-list before answering.
 */
import { useCallback, useEffect, useState } from "react";
import { formatGBP } from "~/lib/pricing";
import { supabase } from "~/lib/supabase";
import type { OrderRecord } from "~/lib/order-export";

interface OrdersListResponse {
  ok?: boolean;
  orders?: OrderRecord[];
  error?: string;
  message?: string;
}

interface PollReport {
  since?: string;
  scanned?: number;
  paid?: number;
  skipped?: number;
  new_orders?: number;
  errors?: string[];
}

interface PollResponse {
  ok?: boolean;
  report?: PollReport;
  reason?: string;
  message?: string;
}

const card = "rounded-lg border border-line bg-carbon";

function statusChip(status: string): string {
  if (status === "delivered") return "border-emerald-400/40 bg-emerald-400/10 text-emerald-300";
  if (status === "exported") return "border-sky-400/40 bg-sky-400/10 text-sky-300";
  return "border-amber-300/40 bg-amber-300/10 text-amber-200";
}

async function accessToken(): Promise<string | null> {
  if (!supabase) return null;
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const token = await accessToken();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  let body: unknown = undefined;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  return { status: res.status, body };
}

export default function AdminOrders() {
  const [loading, setLoading] = useState(true);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [polling, setPolling] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadOrders = useCallback(async () => {
    setError(null);
    try {
      const { status, body } = await api("/api/orders");
      const b = (body ?? {}) as OrdersListResponse;
      if (status !== 200 || b.ok !== true) {
        setOrders([]);
        setError(
          b.message ??
            (status === 401 || status === 403
              ? "This account can't read orders — sign in with the admin account."
              : `Orders could not be loaded (HTTP ${status}).`),
        );
        return;
      }
      setOrders(Array.isArray(b.orders) ? b.orders : []);
    } catch {
      setOrders([]);
      setError("Orders could not be loaded — the orders endpoint could not be reached.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  const runPoll = async () => {
    setPolling(true);
    setNotice(null);
    setError(null);
    try {
      const { status, body } = await api("/api/orders?action=poll", { method: "POST" });
      const b = (body ?? {}) as PollResponse;
      if (status !== 200 || b.ok !== true) {
        setNotice(
          b.message ??
            `The Stripe check could not run (HTTP ${status}). Nothing was changed.`,
        );
        return;
      }
      const r = b.report ?? {};
      const errs = Array.isArray(r.errors) ? r.errors : [];
      setNotice(
        `Stripe check done: scanned ${r.scanned ?? 0} paid session(s) since ${String(r.since ?? "").slice(0, 16).replace("T", " ")} UTC — ${r.new_orders ?? 0} new order(s) captured, ${r.skipped ?? 0} already stored.` +
          (errs.length > 0 ? ` ${errs.length} problem(s): ${errs.join(" ")}` : ""),
      );
      await loadOrders();
    } catch {
      setNotice("The Stripe check could not run — the orders endpoint could not be reached.");
    } finally {
      setPolling(false);
    }
  };

  const toggleDelivered = async (order: OrderRecord, delivered: boolean) => {
    setBusyId(order.order_id);
    setNotice(null);
    try {
      const { status, body } = await api("/api/orders?action=delivered", {
        method: "POST",
        body: JSON.stringify({ order_id: order.order_id, delivered }),
      });
      const b = (body ?? {}) as { ok?: boolean; message?: string };
      if (status !== 200 || b.ok !== true) {
        setNotice(b.message ?? `Could not update ${order.order_id} (HTTP ${status}). Nothing was changed.`);
        return;
      }
      setOrders((prev) =>
        prev.map((o) =>
          o.order_id === order.order_id
            ? {
                ...o,
                status: delivered ? "delivered" : "exported",
                delivered_at: delivered ? new Date().toISOString() : null,
              }
            : o,
        ),
      );
    } catch {
      setNotice(`Could not update ${order.order_id} — the orders endpoint could not be reached.`);
    } finally {
      setBusyId(null);
    }
  };

  const downloadCsv = (order: OrderRecord) => {
    if (!order.supplier_csv) return;
    const blob = new Blob([order.supplier_csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = order.csv_filename ?? `order-${order.order_id}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const copyCsv = async (order: OrderRecord) => {
    if (!order.supplier_csv) return;
    try {
      await navigator.clipboard.writeText(order.supplier_csv);
      setCopiedId(order.order_id);
      setTimeout(() => setCopiedId((id) => (id === order.order_id ? null : id)), 2000);
    } catch {
      setNotice("The clipboard isn't available in this browser — use Download CSV instead.");
    }
  };

  return (
    <section className={card}>
      <div className="flex flex-wrap items-start gap-3 border-b border-line px-6 py-5">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-bold text-white">Orders</h2>
          <p className="mt-1 text-xs leading-relaxed text-steel">
            Paid Stripe Checkout sessions are captured automatically every 10 minutes and turned into
            the supplier's 12-column order CSV. Download the CSV and hand it over (supplier portal /
            orders folder), then tick “Delivered to supplier”.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void runPoll()}
          disabled={polling}
          className="btn btn-red px-4 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
        >
          {polling ? "Checking Stripe…" : "Check Stripe now"}
        </button>
      </div>

      {notice && (
        <div className="border-b border-line bg-white/5 px-6 py-3 text-xs leading-relaxed text-steel">
          {notice}
        </div>
      )}

      {error && (
        <div className="px-6 py-8 text-sm leading-relaxed text-amber-200">{error}</div>
      )}

      {!error && loading && <p className="px-6 py-10 text-sm text-steel-dim">Loading orders…</p>}

      {!error && !loading && orders.length === 0 && (
        <div className="px-6 py-10 text-sm leading-relaxed text-steel">
          No paid orders captured yet. When a customer pays through the Stripe Checkout page, the
          scheduled check stores the order here (with its supplier CSV) within about 10 minutes — or
          press “Check Stripe now”.
        </div>
      )}

      {!error && !loading && orders.length > 0 && (
        <div className="divide-y divide-line">
          {orders.map((o) => (
            <div key={o.order_id} className="px-6 py-5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-semibold text-white">{o.order_id}</span>
                <span
                  className={`rounded border px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${statusChip(o.status)}`}
                >
                  {o.status}
                </span>
                <span className="text-sm font-semibold text-white">
                  {formatGBP(o.amount_total / 100)}
                </span>
                <span className="text-xs text-steel">
                  {o.created_at.slice(0, 16).replace("T", " ")} UTC
                </span>
                <span className="text-xs text-steel-dim">
                  {o.customer_email ?? "no email on the session"}
                  {o.customer_name ? ` · ${o.customer_name}` : ""}
                </span>
                <span className="ml-auto font-mono text-[11px] text-steel-dim">{o.session_id}</span>
              </div>

              <div className="mt-2 text-xs leading-relaxed text-steel">
                {o.basket.length === 0
                  ? "No basket lines on the session."
                  : `${o.basket.length} line${o.basket.length === 1 ? "" : "s"}: ` +
                    o.basket
                      .map((b) => `${b.productId} × ${b.qty}${b.category ? ` (${b.category})` : ""}`)
                      .join(" · ")}
              </div>

              {o.warnings.length > 0 && (
                <ul className="mt-2 list-disc space-y-1 rounded-md border border-amber-300/30 bg-amber-300/10 px-6 py-2 pl-8 text-[11px] leading-relaxed text-amber-200">
                  {o.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!o.supplier_csv}
                  onClick={() => downloadCsv(o)}
                  className="btn btn-outline px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-40"
                  title={o.supplier_csv ? "Download the supplier CSV for this order" : "No CSV could be built for this order"}
                >
                  Download supplier CSV
                </button>
                <button
                  type="button"
                  disabled={!o.supplier_csv}
                  onClick={() => void copyCsv(o)}
                  className="btn btn-outline px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {copiedId === o.order_id ? "Copied" : "Copy supplier CSV"}
                </button>
                <label className="ml-2 flex cursor-pointer items-center gap-2 text-xs text-steel">
                  <input
                    type="checkbox"
                    checked={o.status === "delivered"}
                    disabled={busyId === o.order_id}
                    onChange={(e) => void toggleDelivered(o, e.target.checked)}
                  />
                  Delivered to supplier
                  {o.delivered_at ? (
                    <span className="text-steel-dim">
                      ({o.delivered_at.slice(0, 16).replace("T", " ")} UTC)
                    </span>
                  ) : null}
                </label>
              </div>

              {o.supplier_csv && (
                <details className="mt-3">
                  <summary className="cursor-pointer text-xs font-semibold text-steel hover:text-white">
                    Preview CSV ({o.csv_filename ?? "supplier order CSV"})
                  </summary>
                  <pre className="mt-2 overflow-x-auto rounded-md border border-line bg-night p-3 text-[11px] leading-relaxed text-steel">
                    {o.supplier_csv}
                  </pre>
                </details>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="border-t border-line px-6 py-4 text-[11px] leading-relaxed text-steel-dim">
        Orders are real payments captured from Stripe (not sample data). Supplier item codes and
        unit costs come from the live products table; where the feed gave no trade price the unit
        cost is derived from the retail price and flagged above — confirm it with the supplier
        before sending.
      </div>
    </section>
  );
}
