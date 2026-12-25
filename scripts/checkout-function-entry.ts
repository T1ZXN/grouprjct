/**
 * Bundle entry for the checkout Netlify Function.
 *
 * `export-netlify.ts` bundles this file with Bun.build into
 * dist-netlify/netlify/functions/checkout.js (a single self-contained ESM file
 * exporting `handler`). Nothing secret is inlined: the function reads
 * STRIPE_SECRET_KEY from the Netlify runtime environment.
 */
export { handler } from "../src/lib/checkout-netlify";
