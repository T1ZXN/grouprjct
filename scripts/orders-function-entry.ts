/**
 * Bundle entry for the /admin orders Netlify Function.
 *
 * `export-netlify.ts` bundles this file with Bun.build into
 * dist-netlify/netlify/functions/orders.js (a single self-contained ESM file
 * exporting `handler`). Nothing secret is inlined: the function reads
 * SUPABASE_SERVICE_ROLE_KEY / the admin allow-list from the Netlify runtime
 * environment per request.
 */
export { handler } from "../src/lib/order-export-netlify";
