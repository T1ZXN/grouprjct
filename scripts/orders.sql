-- ============================================================================
-- N2 Wheels — order export: the orders table (paid Stripe sessions → supplier CSV)
-- ============================================================================
-- The owner applies this BY HAND in the Supabase Dashboard → SQL Editor
-- (exactly like scripts/customer-profiles.sql and scripts/sync-fitment-records.sql).
-- It is never run by the site and never run by any script in this repo.
--
-- WHAT IT CREATES
--   public.orders — ONE row per PAID Stripe Checkout Session, written by the
--   scheduled Netlify function (netlify/functions/orders-poll.js, every 10
--   minutes) using the SUPABASE_SERVICE_ROLE_KEY. Each row holds the order
--   fields and the finished 12-column supplier CSV text (supplier_csv), so
--   /admin can show the order and hand the CSV over.
--
-- IDEMPOTENCY
--   session_id is UNIQUE — the poll can run as often as it likes (and two runs
--   can overlap) and a session is still stored exactly ONCE with ONE CSV.
--   order_id is the PRIMARY KEY (our reference, from the checkout's
--   metadata.order_id, e.g. N2W-20261225T153000Z).
--
-- Safe to run more than once (IF NOT EXISTS everywhere).
--
-- HONESTY NOTE: until this has been run, /admin → Orders shows a clear
-- "orders aren't set up yet" message and the poll logs that it could not store
-- anything. Nothing is pretended.
-- ============================================================================

create table if not exists orders (
  -- Our order reference (Stripe metadata.order_id), e.g. N2W-20261225T153000Z.
  order_id text primary key,
  -- Stripe Checkout Session id (cs_…). UNIQUE = the idempotency key.
  session_id text not null unique,
  -- What Stripe charged, in pence (GBP).
  amount_total integer not null default 0,
  currency text not null default 'gbp',
  -- The basket the customer bought: [{ "productId": "...", "qty": 1, "category": "wheels" }]
  basket jsonb not null default '[]'::jsonb,
  customer_email text,
  customer_name text,
  -- paid → exported (supplier CSV built) → delivered (handed to the supplier)
  status text not null default 'paid' check (status in ('paid', 'exported', 'delivered')),
  -- The finished 12-column supplier CSV text (docs/supplier-order-csv-spec.md).
  supplier_csv text,
  csv_filename text,
  -- Anything the owner should check before sending the CSV (blank item code,
  -- derived unit cost, product missing from the catalogue, …).
  warnings jsonb not null default '[]'::jsonb,
  exported_at timestamptz,
  delivered_at timestamptz,
  -- The Stripe session's creation time (when the order was placed).
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists orders_created_at_idx on orders (created_at desc);

-- ── Row-level security ──────────────────────────────────────────────────────
-- RLS on with NO policies: the anon/authenticated keys can read or write
-- NOTHING here (orders carry customer emails — they are not public data).
-- The scheduled poll and the /api/orders endpoint use the SERVICE ROLE key
-- server-side (Netlify function runtime only), and /api/orders verifies the
-- signed-in admin's token against the admin allow-list before answering.
alter table orders enable row level security;

-- ── Verification (run after the block above) ────────────────────────────────
-- Expect the table present, RLS enabled and zero policies:
--
--   select column_name, data_type from information_schema.columns
--    where table_name = 'orders' order by ordinal_position;
--   select relname, relrowsecurity from pg_class where relname = 'orders';
--   select count(*) from pg_policies where tablename = 'orders';   -- expect 0
--
-- ── What the owner also needs in Netlify → Site settings → Environment ─────
--   STRIPE_SECRET_KEY            — already saved (used by the checkout).
--   SUPABASE_SERVICE_ROLE_KEY    — Supabase → Project Settings → API → service_role
--                                  key (secret; server-side functions only).
--   VITE_SUPABASE_URL            — already saved (the poll reads it at runtime).
--   VITE_ADMIN_EMAILS            — comma-separated admin emails (the allow-list
--                                  that unlocks /admin → Orders).
-- Then redeploy so the scheduled function is registered.
