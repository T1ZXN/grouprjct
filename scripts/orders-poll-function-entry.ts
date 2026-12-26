/**
 * Bundle entry for the SCHEDULED order-capture Netlify Function.
 *
 * `export-netlify.ts` bundles this file with Bun.build into
 * dist-netlify/netlify/functions/orders-poll.js (a single self-contained ESM
 * file exporting `handler`), and the schedule is declared in netlify.toml
 * (functions."orders-poll" schedule: every 10 minutes). Nothing secret is
 * inlined: the function reads STRIPE_SECRET_KEY and SUPABASE_SERVICE_ROLE_KEY
 * from the Netlify runtime environment.
 */
export { handler } from "../src/lib/order-poll-netlify";
