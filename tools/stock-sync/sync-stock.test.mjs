/**
 * tools/stock-sync/sync-stock.test.mjs — Bun tests for the supplier stock sync.
 *
 * Mirrors the admin import suite's stock cases (scripts/test-supabase-import.ts
 * §6/§7): Wolfrace UK/Europe/Total stock rules, every recognised generic
 * stock/qty header, quantity parsing, status words, status+qty together,
 * numeric status column, EXAMPLE row skip, and the feed-with-NO-stock-column
 * "leave stock untouched" contract — plus the REST update / dry-run / APPLY /
 * archive / sync.log behaviour with a fake fetch (no network, no real DB).
 *
 * Run: bun test tools/stock-sync
 */
import { describe, test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseStockCsv,
  parseStockQuantity,
  resolveFeedStock,
  mapFeedStockToStatus,
  stockCodeFromCounts,
  runSync,
  patchStockStatus,
} from "./sync-stock.mjs";

/* ── helpers ──────────────────────────────────────────────────────────────── */

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "n2-stock-sync-"));
}
function writeCsv(dir, name, content) {
  fs.writeFileSync(path.join(dir, name), content, "utf8");
}
function makeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  fn.calls = calls;
  return fn;
}
const okFetch = (rowsFor = () => [{ id: "imp-x", stock_status: "In Stock" }]) =>
  makeFetch(async (url) => new Response(JSON.stringify(rowsFor(url)), { status: 200 }));

/* ── 1. Wolfrace UK/Europe/Total stock rules (import suite §7) ────────────── */

describe("Wolfrace UK/Europe/Total stock columns", () => {
  const WOLF_CSV = `UK stock,Europe stock,Total stock,sku,blank part number,brand,design,color,width,diameter,wheelSize,offset,offset blanks,pcd,pcd_2,loadRating,centreBore,weight,tradePrice,retailExVat,retailIncVat,image url,origin
0,0,0,EXAMPLE,EXAMPLE,EXAMPLE,Example,EXAMPLE,8,18,8x18,38,,5x100,,1000,84.1,10,90,140,168,,UK
217,0,217,WOF12058020BLK38,OV12058020,Wolfrace Eurosport,Wolfsburg,Gloss Black,8,20,8x20,38,,5x120,,1100,110,12.2,112.5,135,162,https://www.wolfrace.co.uk/images/alloywheels/WOFBLK2.webp,china
0,100,100,WGEN11259020BKM38,,Wolfhart Flowformed,Genesis 2,Gloss Black Polished Face,9,20,9x20,38,,5x112,,875,72.6,11.9,90,112.5,135,https://www.wolfrace.co.uk/images/alloywheels/progen2.webp,china
0,0,0,AST60537V71-0,,Wolfrace Eurosport TUV,Astorga,Polar Silver,6,15,6x15,37,,5x100,,590,70.1,7.41,88.75,106.5,127.8,https://www.wolfrace.co.uk/images/alloywheels/wolfrace_eurosport_astorga_polar_silver_1.webp,poland`;

  const parsed = parseStockCsv(WOLF_CSV);

  test("shape detected as wolfrace, stock columns present", () => {
    expect(parsed.shape).toBe("wolfrace");
    expect(parsed.hasStockColumns).toBe(true);
  });

  test("EXAMPLE/template row is skipped, never synced", () => {
    expect(parsed.updates.some((u) => u.sku === "EXAMPLE")).toBe(false);
    expect(parsed.skipped.some((s) => s.reason.includes("EXAMPLE"))).toBe(true);
  });

  test("UK > 0 → In Stock (and UK/Europe/Total counts kept)", () => {
    const u = parsed.updates.find((x) => x.sku === "WOF12058020BLK38");
    expect(u.status).toBe("In Stock");
    expect(u.stockCode).toBe("in_stock");
    expect(u.ukStock).toBe(217);
    expect(u.europeStock).toBe(0);
    expect(u.totalStock).toBe(217);
    expect(u.quantity).toBe(217);
  });

  test("UK 0 + Europe > 0 → Available to order", () => {
    const u = parsed.updates.find((x) => x.sku === "WGEN11259020BKM38");
    expect(u.status).toBe("Available to order");
    expect(u.stockCode).toBe("available_to_order");
    expect(u.quantity).toBe(100);
  });

  test("UK 0 + Europe 0 → Out of stock", () => {
    const u = parsed.updates.find((x) => x.sku === "AST60537V71-0");
    expect(u.status).toBe("Out of stock");
    expect(u.stockCode).toBe("out_of_stock");
  });

  test("stockCodeFromCounts matches the importer", () => {
    expect(stockCodeFromCounts(217, 0)).toBe("in_stock");
    expect(stockCodeFromCounts(0, 100)).toBe("available_to_order");
    expect(stockCodeFromCounts(0, 0)).toBe("out_of_stock");
    expect(stockCodeFromCounts(undefined, undefined)).toBe("out_of_stock");
  });

  test("trade-only fixture shape (SKU + UK Stock only, mixed case)", () => {
    const csv = `SKU,Brand,Design,Colour,Width,Diameter,Offset,PCD,UK Stock,Trade Price
AWU-BM18-01,Automotive Wheels UK,Rivet,Gloss Black,8,18,45,5x120,24,120
AWU-AU20-03,Automotive Wheels UK,Rivet,Silver,9,20,35,5x114.3,0,99.99`;
    const p = parseStockCsv(csv);
    expect(p.shape).toBe("wolfrace");
    expect(p.updates.find((u) => u.sku === "AWU-BM18-01").status).toBe("In Stock");
    expect(p.updates.find((u) => u.sku === "AWU-AU20-03").status).toBe("Out of stock");
  });
});

/* ── 2. Generic stock/qty headers (import suite §6) ───────────────────────── */

describe("generic stock / qty columns", () => {
  const QUANTITY_HEADERS = [
    "Stock",
    "Qty",
    "Quantity",
    "Stock Qty",
    "Stock Quantity",
    "Amount",
    "Balance",
    "On Hand",
    "Quantity Available",
    "Stock Count",
    "Stock Level",
    "In Stock",
    "Free Stock",
    "Total Stock",
  ];

  test("every recognised quantity header lands: 7 → In Stock, 0 → Out of stock", () => {
    for (const header of QUANTITY_HEADERS) {
      const seven = parseStockCsv(`supplierId,${header}\nFZ-Q1,7`);
      expect(seven.updates.length).toBe(1);
      expect(seven.updates[0].sku).toBe("FZ-Q1");
      expect(seven.updates[0].status).toBe("In Stock");
      expect(seven.updates[0].quantity).toBe(7);

      const zero = parseStockCsv(`supplierId,${header}\nFZ-Q1,0`);
      expect(zero.updates.length).toBe(1);
      expect(zero.updates[0].status).toBe("Out of stock");
      expect(zero.updates[0].quantity).toBe(0);
    }
  });

  test("SKU header (uppercase) maps to supplierId", () => {
    const p = parseStockCsv(`SKU,Stock\nFZ-Q1,4`);
    expect(p.updates.length).toBe(1);
    expect(p.updates[0].sku).toBe("FZ-Q1");
    expect(p.updates[0].status).toBe("In Stock");
  });

  test("status-word feed still works: code kept, no quantity invented", () => {
    const p = parseStockCsv(`supplierId,Stock Status\nFZ-Q1,in_stock`);
    expect(p.updates[0].status).toBe("In Stock");
    expect(p.updates[0].stockCode).toBe("in_stock");
    expect(p.updates[0].quantity).toBeUndefined();
  });

  test("status + quantity columns together keep BOTH", () => {
    const p = parseStockCsv(`supplierId,Stock Status,Qty\nFZ-Q2,available_to_order,3`);
    expect(p.updates[0].stockCode).toBe("available_to_order");
    expect(p.updates[0].quantity).toBe(3);
    expect(p.updates[0].status).toBe("Available to order");
  });

  test("a NUMBER in a status-named column is read as a count → in_stock", () => {
    const p = parseStockCsv(`supplierId,Stock\nFZ-Q1,12`);
    expect(p.updates[0].stockCode).toBe("in_stock");
    expect(p.updates[0].quantity).toBe(12);
    expect(p.updates[0].status).toBe("In Stock");
  });

  test("unknown status word → honest 'Contact us' fallback", () => {
    const p = parseStockCsv(`supplierId,Stock Status\nFZ-Q1,banana`);
    expect(p.updates[0].status).toBe("Contact us");
  });

  test("resolveFeedStock prefers the dedicated quantity column and ignores empty cells", () => {
    const r = resolveFeedStock({ stock: "in_stock", stockqty: "", qty: "9", amount: "1" });
    expect(r.statusCode).toBe("in_stock");
    expect(r.quantity).toBe(9);
    expect(r.fromFeed).toBe(true);
  });

  test("mapFeedStockToStatus vocabulary matches the site", () => {
    expect(mapFeedStockToStatus("in_stock")).toBe("In Stock");
    expect(mapFeedStockToStatus("available_to_order")).toBe("Available to order");
    expect(mapFeedStockToStatus("out_of_stock")).toBe("Out of stock");
    expect(mapFeedStockToStatus("???")).toBe("Contact us");
  });
});

/* ── 3. Quantity parsing (import suite §6) ────────────────────────────────── */

describe("parseStockQuantity", () => {
  const cases = [
    ["12", 12],
    [" 12 ", 12],
    ["12.0", 12],
    ["1,234", 1234],
    ["12,5", 12.5],
    ["0", 0],
    ["", undefined],
    ["   ", undefined],
    ["-", undefined],
    ["n/a", undefined],
    ["-3", undefined],
    ["12 pcs", undefined],
    ["in_stock", undefined],
    ["undefined-ish text", undefined],
  ];
  test("numbers pass, empty/non-numeric/negative → undefined (never a crash)", () => {
    for (const [raw, want] of cases) {
      expect(parseStockQuantity(raw)).toBe(want);
    }
  });
});

/* ── 4. Feed with NO stock column leaves stock untouched ──────────────────── */

describe("no stock column → stock untouched", () => {
  test("rows are skipped, zero updates planned, hasStockColumns false", () => {
    const p = parseStockCsv(`supplierId,name,price,category\nFZ-Q1,Quantity Wheel,200,wheels`);
    expect(p.hasStockColumns).toBe(false);
    expect(p.updates.length).toBe(0);
    expect(p.skipped.length).toBe(1);
    expect(p.skipped[0].reason).toContain("untouched");
  });

  test("a row with an empty stock cell is left untouched, not zeroed", () => {
    const p = parseStockCsv(`supplierId,Qty\nFZ-Q1,`);
    expect(p.updates.length).toBe(0);
    expect(p.skipped[0].reason).toContain("untouched");
  });

  test("missing sku is skipped", () => {
    const p = parseStockCsv(`supplierId,Qty\n,7`);
    expect(p.updates.length).toBe(0);
    expect(p.skipped[0].reason).toContain("missing sku");
  });

  test("duplicate SKU in one file: last row wins", () => {
    const p = parseStockCsv(`supplierId,Qty\nFZ-Q1,7\nFZ-Q1,0`);
    expect(p.updates.length).toBe(1);
    expect(p.updates[0].status).toBe("Out of stock");
    expect(p.skipped.some((s) => s.reason.includes("duplicate sku"))).toBe(true);
  });

  test("quoted fields and CRLF parse cleanly", () => {
    const p = parseStockCsv(`supplierId,Stock\r\n"FZ, Q1",7\r\n`);
    expect(p.updates[0].sku).toBe("FZ, Q1");
    expect(p.updates[0].status).toBe("In Stock");
  });

  test("empty file → no updates", () => {
    const p = parseStockCsv("");
    expect(p.shape).toBe("empty");
    expect(p.updates.length).toBe(0);
  });
});

/* ── 5. DRY RUN (default): prints plans, writes nothing ───────────────────── */

describe("dry run (default)", () => {
  test("no fetch calls, no archive, no sync.log, files stay in place", async () => {
    const dir = tmpDir();
    writeCsv(dir, "stock.csv", `UK stock,Europe stock,Total stock,sku\n5,0,5,SKU-1\n0,2,2,SKU-2\n`);
    const fetchImpl = okFetch();
    const lines = [];
    const report = await runSync({
      dir,
      apply: false,
      env: { SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "dummy" },
      fetchImpl,
      log: (l) => lines.push(l),
    });
    expect(fetchImpl.calls.length).toBe(0);
    expect(fs.existsSync(path.join(dir, "processed"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "sync.log"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "stock.csv"))).toBe(true);
    expect(report.mode).toBe("DRY_RUN");
    expect(report.updates).toBe(2);
    expect(report.archived).toBe(0);
    expect(lines.join("\n")).toContain("SKU-1 → In Stock");
    expect(lines.join("\n")).toContain("SKU-2 → Available to order");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("dry run works with no Supabase env at all", async () => {
    const dir = tmpDir();
    writeCsv(dir, "stock.csv", `SKU,Qty\nSKU-1,3\n`);
    const report = await runSync({ dir, apply: false, env: {}, fetchImpl: okFetch(), log: () => {} });
    expect(report.updates).toBe(1);
    expect(report.failed).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

/* ── 6. APPLY: REST update by SKU, archive, sync.log ──────────────────────── */

describe("apply mode", () => {
  const env = { SUPABASE_URL: "https://example.supabase.co/", SUPABASE_SERVICE_ROLE_KEY: "test-service-key" };

  test("PATCHes products by specs->>supplierId, counts matched, archives, logs", async () => {
    const dir = tmpDir();
    writeCsv(
      dir,
      "wolfrace.csv",
      `UK stock,Europe stock,Total stock,sku\n217,0,217,WOF1\n0,0,0,WOF2\n0,100,100,WOF3\n`,
    );
    const fetchImpl = makeFetch(async (url) => {
      if (url.includes("WOF3")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify([{ id: "imp-x" }]), { status: 200 });
    });
    const report = await runSync({ dir, apply: true, env, fetchImpl, log: () => {} });

    expect(fetchImpl.calls.length).toBe(3);
    const first = fetchImpl.calls[0];
    expect(first.init.method).toBe("PATCH");
    expect(first.url).toBe("https://example.supabase.co/rest/v1/products?specs->>supplierId=eq.WOF1");
    expect(first.init.headers.apikey).toBe("test-service-key");
    expect(first.init.headers.Authorization).toBe("Bearer test-service-key");
    expect(first.init.headers.Prefer).toBe("return=representation");
    expect(JSON.parse(first.init.body).stock_status).toBe("In Stock");
    expect(JSON.parse(fetchImpl.calls[2].init.body).stock_status).toBe("Available to order");

    expect(report.matched).toBe(2);
    expect(report.unmatched.length).toBe(1);
    expect(report.unmatched[0].sku).toBe("WOF3");
    expect(report.failed).toBe(0);
    expect(report.archived).toBe(1);

    // archived to processed/, original gone, sync.log appended
    expect(fs.existsSync(path.join(dir, "wolfrace.csv"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "processed", "wolfrace.csv"))).toBe(true);
    const log = fs.readFileSync(path.join(dir, "sync.log"), "utf8");
    expect(log).toContain("APPLY");
    expect(log).toContain("updates=3");
    expect(log).toContain("matched=2");
    expect(log).toContain("unmatched=1");
    expect(log).toContain("archived=processed/wolfrace.csv");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("no stock column → no PATCH, file still consumed + archived", async () => {
    const dir = tmpDir();
    writeCsv(dir, "prices-only.csv", `supplierId,name,price\nFZ-Q1,Wheel,200\n`);
    const fetchImpl = okFetch();
    const report = await runSync({ dir, apply: true, env, fetchImpl, log: () => {} });
    expect(fetchImpl.calls.length).toBe(0);
    expect(report.updates).toBe(0);
    expect(report.archived).toBe(1);
    expect(fs.existsSync(path.join(dir, "processed", "prices-only.csv"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("refuses APPLY without SUPABASE_SERVICE_ROLE_KEY: nothing written, files untouched", async () => {
    const dir = tmpDir();
    writeCsv(dir, "stock.csv", `SKU,Qty\nSKU-1,3\n`);
    const fetchImpl = okFetch();
    await expect(
      runSync({ dir, apply: true, env: { SUPABASE_URL: "https://example.supabase.co" }, fetchImpl, log: () => {} }),
    ).rejects.toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(fetchImpl.calls.length).toBe(0);
    expect(fs.existsSync(path.join(dir, "stock.csv"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "processed"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "sync.log"))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("HTTP failure leaves the file in place and logs the failure", async () => {
    const dir = tmpDir();
    writeCsv(dir, "stock.csv", `SKU,Qty\nSKU-1,3\n`);
    const fetchImpl = makeFetch(async () => new Response("boom", { status: 500 }));
    const report = await runSync({ dir, apply: true, env, fetchImpl, log: () => {} });
    expect(report.failed).toBe(1);
    expect(report.archived).toBe(0);
    expect(fs.existsSync(path.join(dir, "stock.csv"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "processed", "stock.csv"))).toBe(false);
    const log = fs.readFileSync(path.join(dir, "sync.log"), "utf8");
    expect(log).toContain("failed=1");
    expect(log).toContain("archived=no");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("401 aborts the run: remaining files stay in place", async () => {
    const dir = tmpDir();
    writeCsv(dir, "a.csv", `SKU,Qty\nSKU-1,3\nSKU-2,4\n`);
    writeCsv(dir, "b.csv", `SKU,Qty\nSKU-3,5\n`);
    const fetchImpl = makeFetch(async () => new Response("unauthorised", { status: 401 }));
    const report = await runSync({ dir, apply: true, env, fetchImpl, log: () => {} });
    expect(fetchImpl.calls.length).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.archived).toBe(0);
    expect(fs.existsSync(path.join(dir, "a.csv"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "b.csv"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("only *.csv files are processed (sorted), subdirs/log ignored; existing archive name kept", async () => {
    const dir = tmpDir();
    writeCsv(dir, "b.csv", `SKU,Qty\nSKU-B,1\n`);
    writeCsv(dir, "a.csv", `SKU,Qty\nSKU-A,1\n`);
    fs.writeFileSync(path.join(dir, "notes.txt"), "ignore me");
    fs.mkdirSync(path.join(dir, "processed"));
    fs.writeFileSync(path.join(dir, "processed", "a.csv"), "old");
    const fetchImpl = okFetch();
    const report = await runSync({ dir, apply: true, env, fetchImpl, log: () => {} });
    expect(fetchImpl.calls.map((c) => c.url.split("eq.")[1])).toEqual(["SKU-A", "SKU-B"]);
    expect(report.archived).toBe(2);
    expect(fs.existsSync(path.join(dir, "notes.txt"))).toBe(true);
    // existing processed/a.csv was preserved; new archive has a timestamp suffix
    expect(fs.readFileSync(path.join(dir, "processed", "a.csv"), "utf8")).toBe("old");
    const archived = fs
      .readdirSync(path.join(dir, "processed"))
      .filter((n) => n !== "a.csv" && /^a\..+\.csv$/.test(n));
    expect(archived.length).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("missing directory throws an honest error", async () => {
    await expect(
      runSync({ dir: path.join(os.tmpdir(), "n2-does-not-exist-xyz"), apply: false, env: {}, log: () => {} }),
    ).rejects.toThrow(/Stock directory not found/);
  });
});

/* ── 7. patchStockStatus unit contract ────────────────────────────────────── */

describe("patchStockStatus", () => {
  test("builds the JSON-path filter, sends the service key, returns matched count", async () => {
    const fetchImpl = makeFetch(
      async () =>
        new Response(JSON.stringify([{ id: "imp-1" }, { id: "imp-2" }]), {
          status: 200,
        }),
    );
    const matched = await patchStockStatus({
      baseUrl: "https://x.supabase.co/",
      serviceKey: "k",
      sku: "A/B C",
      status: "In Stock",
      fetchImpl,
    });
    expect(matched).toBe(2);
    expect(fetchImpl.calls[0].url).toBe("https://x.supabase.co/rest/v1/products?specs->>supplierId=eq.A%2FB%20C");
    expect(JSON.parse(fetchImpl.calls[0].init.body)).toEqual({ stock_status: "In Stock" });
  });
});
