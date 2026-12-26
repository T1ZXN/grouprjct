/**
 * N2 Wheels — the server-side catalogue read for the checkout endpoint.
 *
 * The endpoint never trusts a price sent by the browser: it looks the product
 * up itself and charges THAT price. This module is the one place the server
 * reads the catalogue:
 *
 *   1. Supabase REST (`public.products`, anon key — the table is public-read):
 *      `id, category, name, brand, price_gbp` — `price_gbp` is the retail price
 *      INCLUDING VAT in GBP (the same column the store layer maps to
 *      `retailPriceIncVat`, see src/lib/store.ts rowToProduct).
 *   2. The in-repo SAMPLE catalogue fills in any id the database doesn't know
 *      (e.g. a basket built before the live rows arrived, or an env-less build).
 *      Database rows always win for an id they contain.
 *
 * If Supabase is not configured, unreachable or empty, the sample catalogue is
 * returned — the same graceful fallback `loadProducts()` gives the pages, so
 * the endpoint still works on a build without database env vars.
 *
 * This reads with plain `fetch` (no supabase-js, no `import.meta.env`) so the
 * SAME code runs inside the bundled Netlify function and the dev server route.
 */
import { demoAllProducts } from "~/data/products";
import type { CatalogueItem } from "~/lib/checkout-session";
import type { EnvBag, FetchLike } from "~/lib/checkout-stripe-api";

const PRODUCTS_SELECT = "id,category,name,brand,price_gbp";

const VALID_CATEGORIES = ["wheels", "tyres", "packages", "accessories"];

/** The in-repo SAMPLE catalogue as checkout rows (retail price inc. VAT). */
export function demoCatalogue(): CatalogueItem[] {
  return demoAllProducts.map((p) => ({
    id: p.id,
    category: p.category,
    name: p.name,
    brand: p.brand,
    priceIncVat: p.retailPriceIncVat,
  }));
}

/** Supabase connection details from an env bag (Vite name first, then plain). */
export function readSupabaseConfig(env: EnvBag): { url: string; anonKey: string } | null {
  const url = (env.VITE_SUPABASE_URL ?? env.SUPABASE_URL ?? "").trim();
  const anonKey = (env.VITE_SUPABASE_ANON_KEY ?? env.SUPABASE_ANON_KEY ?? "").trim();
  if (url === "" || anonKey === "") return null;
  return { url: url.replace(/\/+$/, ""), anonKey };
}

interface ProductRestRow {
  id?: unknown;
  category?: unknown;
  name?: unknown;
  brand?: unknown;
  price_gbp?: unknown;
}

function rowToCatalogueItem(row: ProductRestRow): CatalogueItem | null {
  const id = typeof row.id === "string" ? row.id.trim() : "";
  const category = typeof row.category === "string" ? row.category.trim() : "";
  const price = typeof row.price_gbp === "number" ? row.price_gbp : NaN;
  if (id === "" || !VALID_CATEGORIES.includes(category)) return null;
  if (!Number.isFinite(price) || price <= 0) return null;
  const name = typeof row.name === "string" && row.name.trim() !== "" ? row.name.trim() : id;
  const brand = typeof row.brand === "string" ? row.brand.trim() : "";
  return { id, category, name, brand, priceIncVat: price };
}

/**
 * Load the catalogue for a checkout request: live Supabase rows first, the
 * sample catalogue filling any gap. Never throws — any failure leaves the
 * sample rows in place.
 */
export async function loadCatalogueForCheckout(
  env: EnvBag,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<CatalogueItem[]> {
  const demo = demoCatalogue();
  const config = readSupabaseConfig(env);
  if (!config) return demo;
  let rows: ProductRestRow[] = [];
  try {
    const res = await fetchImpl(
      `${config.url}/rest/v1/products?select=${PRODUCTS_SELECT}`,
      {
        method: "GET",
        headers: {
          apikey: config.anonKey,
          Authorization: `Bearer ${config.anonKey}`,
          Accept: "application/json",
        },
      },
    );
    if (!res.ok) return demo;
    const data: unknown = await res.json();
    if (Array.isArray(data)) rows = data as ProductRestRow[];
  } catch {
    return demo;
  }
  const live = rows
    .map(rowToCatalogueItem)
    .filter((p): p is CatalogueItem => p !== null);
  if (live.length === 0) return demo;
  const liveIds = new Set(live.map((p) => `${p.category}:${p.id}`));
  const liveIdsAnyCategory = new Set(live.map((p) => p.id));
  // Database rows win for an id they contain; sample rows only fill gaps.
  const extra = demo.filter(
    (p) => !liveIds.has(`${p.category}:${p.id}`) && !liveIdsAnyCategory.has(p.id),
  );
  return [...live, ...extra];
}
