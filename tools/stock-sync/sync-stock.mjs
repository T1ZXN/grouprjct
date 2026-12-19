#!/usr/bin/env node
/**
 * tools/stock-sync/sync-stock.mjs — supplier stock CSV → Supabase products.stock_status.
 *
 * Node >= 20, no runtime dependencies. Reads every *.csv directly inside the
 * directory argument (default /srv/sftp/tyroom/stock), extracts SKU + stock
 * status with the SAME column rules as the admin importer (src/lib/import.ts +
 * src/lib/stock.ts, PR #17):
 *
 *   • Wolfrace-style feeds (`UK stock` / `Europe stock` / `Total stock` + `sku`):
 *       UK > 0 → "In Stock"; UK 0 + Europe > 0 → "Available to order";
 *       both 0 / missing → "Out of stock". EXAMPLE/template rows are skipped.
 *   • Generic feeds (`stock`, `stock status`, `qty`, `quantity`, `amount`,
 *     `balance`, `on hand`, `total stock`, …): status words map through
 *     mapFeedStockToStatus; a number is a count (>0 in stock, 0 out of stock).
 *   • A feed (or row) with NO stock column leaves the catalogue's stock
 *     untouched — never zeroed as a side effect.
 *
 * Updates Supabase `public.products` by SKU via REST. The schema has no `sku`
 * column: the importer stores the SKU in `specs.supplierId` (see
 * src/lib/importPersistence.ts withStock), so each update is
 *   PATCH /rest/v1/products?specs->>supplierId=eq.<sku>
 * with `Prefer: return=representation`, and the returned rows are counted as
 * "matched".
 *
 * Env: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (required ONLY for writes).
 * DRY RUN is the default: prints planned changes and writes nothing at all
 * (no DB calls, no archive, no log). `APPLY=1` enables writes, archiving
 * consumed files to <dir>/processed/ and appending the run to <dir>/sync.log.
 *
 * Usage:
 *   node tools/stock-sync/sync-stock.mjs [dir]
 *   APPLY=1 SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node tools/stock-sync/sync-stock.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_DIR = "/srv/sftp/tyroom/stock";

/* ── CSV parsing (quoted-field aware; mirrors src/lib/import.ts) ──────────── */

export function parseCsvTable(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const src = String(text ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

/* ── Header normalisation (same rules as the admin importer) ─────────────── */

/** Lower-case + strip every non-alphanumeric character: "UK stock" → "ukstock". */
export function rawHeaderKey(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** Generic/Forzza header aliases from src/lib/import.ts (stock + SKU columns). */
const GENERIC_HEADER_ALIASES = {
  sku: "supplierid",
  partnumber: "supplierid",
  productcode: "supplierid",
  manufacturerpartnumber: "supplierid",
  mpn: "supplierid",
  stockstatus: "stock",
  availability: "stock",
  stocklevel: "stock",
  inout: "stock",
  instock: "stock",
  available: "stock",
  stockqty: "stockqty",
  stockquantity: "stockqty",
  qty: "stockqty",
  quantity: "stockqty",
  qtyinstock: "stockqty",
  instockqty: "stockqty",
  quantityinstock: "stockqty",
  numinstock: "stockqty",
  numbersinstock: "stockqty",
  quantityavailable: "stockqty",
  qtyavailable: "stockqty",
  availableqty: "stockqty",
  stockavailable: "stockqty",
  stockcount: "stockqty",
  amount: "stockqty",
  balance: "stockqty",
  onhand: "stockqty",
  onhandqty: "stockqty",
  freestock: "stockqty",
  totalstock: "stockqty",
};

/** Wolfrace / wheelTrade column map from src/lib/import.ts (stock + SKU columns). */
const WOLFRACE_COLUMN_MAP = {
  sku: "supplierid",
  partnumber: "supplierid",
  productcode: "supplierid",
  manufacturerpartnumber: "supplierid",
  mpn: "supplierid",
  ukstock: "ukstock",
  stock: "ukstock",
  stocklevel: "ukstock",
  instock: "ukstock",
  qty: "ukstock",
  quantity: "ukstock",
  stockqty: "ukstock",
  stockquantity: "ukstock",
  qtyinstock: "ukstock",
  instockqty: "ukstock",
  stockcount: "ukstock",
  amount: "ukstock",
  balance: "ukstock",
  onhand: "ukstock",
  onhandqty: "ukstock",
  freestock: "ukstock",
  stockavailable: "ukstock",
  europestock: "europestock",
  eustock: "europestock",
  europeanstock: "europestock",
  eustockqty: "europestock",
  totalstock: "totalstock",
};

/**
 * Headers that select the Wolfrace warehouse-count rules. Only the UK/Europe
 * warehouse columns do: a generic feed with just "Total Stock" keeps the
 * generic quantity rule (total 7 → In Stock), exactly like the importer's
 * Forzza path.
 */
const WOLFRACE_DETECT_KEYS = new Set(["ukstock", "europestock", "eustock", "europeanstock", "eustockqty"]);

const STOCK_HEADER_KEYS = new Set(["stock", "stockqty", "ukstock", "europestock", "totalstock"]);

/* ── Stock rules (copied from src/lib/import.ts + src/lib/stock.ts) ───────── */

function fin(s) {
  if (s === undefined || String(s).trim() === "") return false;
  const n = Number(String(s).replace(",", "."));
  return Number.isFinite(n);
}
function num(s) {
  if (!fin(s)) return undefined;
  return Number(String(s).replace(",", "."));
}

/**
 * Parse a supplier-feed QUANTITY. Deliberately tolerant but never inventive:
 * anything that is not a plain number is undefined, and this never throws.
 */
export function parseStockQuantity(raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  }
  const t = String(raw)
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\s+/g, "");
  if (t === "") return undefined;
  const numeric = (s) => {
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) return numeric(t.replace(/,/g, ""));
  if (/^\d{1,3}(?:\.\d{3}){2,}(?:,\d+)?$/.test(t)) {
    return numeric(t.replace(/\./g, "").replace(",", "."));
  }
  if (/^\d+(?:[.,]\d+)?$/.test(t)) return numeric(t.replace(",", "."));
  return undefined;
}

/** Raw feed stock code → site StockStatus vocabulary (src/lib/stock.ts). */
export function mapFeedStockToStatus(code) {
  const c = String(code ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  if (["in_stock", "instock", "available", "delivery", "1", "true", "yes", "y", "in"].includes(c)) {
    return "In Stock";
  }
  if (["out_of_stock", "outofstock", "out", "unavailable", "discontinued", "0", "false", "no", "n"].includes(c)) {
    return "Out of stock";
  }
  if (
    [
      "on_order",
      "onorder",
      "order",
      "backorder",
      "available_to_order",
      "availabletoorder",
      "preorder",
      "eta",
      "awaiting",
    ].includes(c)
  ) {
    return "Available to order";
  }
  return "Contact us";
}

/** UK/Europe warehouse counts → stock code (src/lib/import.ts stockCodeFromCounts). */
export function stockCodeFromCounts(ukStock, europeStock) {
  const uk = ukStock ?? 0;
  const eu = europeStock ?? 0;
  if (uk > 0) return "in_stock";
  if (eu > 0) return "available_to_order";
  return "out_of_stock";
}

const QUANTITY_KEYS = [
  "stockqty",
  "qty",
  "quantity",
  "stockcount",
  "onhand",
  "onhandqty",
  "amount",
  "balance",
  "totalstock",
  "freestock",
  "stockavailable",
];

/** Feed record → stock verdict (src/lib/import.ts resolveFeedStock). */
export function resolveFeedStock(record) {
  let quantity;
  for (const key of QUANTITY_KEYS) {
    const q = parseStockQuantity(record[key]);
    if (q !== undefined) {
      quantity = q;
      break;
    }
  }

  let statusCode = (record.stock ?? "").trim();
  if (statusCode !== "") {
    const asCount = parseStockQuantity(statusCode);
    if (asCount !== undefined) {
      if (quantity === undefined) quantity = asCount;
      statusCode = "";
    }
  }

  if (statusCode === "" && quantity !== undefined) {
    statusCode = quantity > 0 ? "in_stock" : "out_of_stock";
  }
  return { statusCode, quantity, fromFeed: statusCode !== "" || quantity !== undefined };
}

/** The supplier's own template/EXAMPLE row — never imported (src/lib/import.ts). */
export function isExampleRow(record) {
  const marker = (v) => String(v ?? "").trim().toUpperCase() === "EXAMPLE";
  return marker(record.supplierid) || marker(record.brand) || marker(record.design) || marker(record.name);
}

/* ── Stock CSV → planned updates ──────────────────────────────────────────── */

/**
 * Parse one supplier stock CSV. Returns:
 *   { shape: "wolfrace" | "generic" | "empty", hasStockColumns,
 *     rowCount, updates: [{ sku, status, stockCode, quantity?, ukStock?,
 *     europeStock?, totalStock?, line }], skipped: [{ line, sku?, reason }] }
 * Rows with no stock figure are reported in `skipped` (stock left untouched).
 */
export function parseStockCsv(text) {
  const rows = parseCsvTable(text);
  if (rows.length === 0) {
    return { shape: "empty", hasStockColumns: false, rowCount: 0, updates: [], skipped: [] };
  }

  const rawKeys = rows[0].map((h) => rawHeaderKey(h));
  const isWolfrace = rawKeys.some((k) => WOLFRACE_DETECT_KEYS.has(k));
  const header = rows[0].map((h) => {
    const k = rawHeaderKey(h);
    if (isWolfrace) return WOLFRACE_COLUMN_MAP[k] ?? k;
    return GENERIC_HEADER_ALIASES[k] ?? k;
  });
  const hasStockColumns = header.some((h) => STOCK_HEADER_KEYS.has(h));

  const updates = [];
  const skipped = [];

  rows.slice(1).forEach((dataRow, i) => {
    const line = i + 2; // 1-based file line (header is line 1)
    const record = {};
    dataRow.forEach((cell, j) => {
      record[header[j] ?? `col${j}`] = String(cell ?? "").trim();
    });

    if (isExampleRow(record)) {
      skipped.push({ line, sku: record.supplierid ?? "", reason: "EXAMPLE/template row — skipped." });
      return;
    }
    const sku = (record.supplierid ?? "").trim();
    if (!sku) {
      skipped.push({ line, sku: "", reason: "missing sku — skipped." });
      return;
    }

    let stockCode = "";
    let quantity;
    let ukStock;
    let europeStock;
    let totalStock;
    let fromFeed = false;

    if (isWolfrace) {
      ukStock = num(record.ukstock);
      europeStock = num(record.europestock);
      totalStock = num(record.totalstock);
      fromFeed = ukStock !== undefined || europeStock !== undefined || totalStock !== undefined;
      if (fromFeed) {
        stockCode = stockCodeFromCounts(ukStock, europeStock);
        quantity =
          (ukStock ?? 0) > 0
            ? ukStock
            : (europeStock ?? 0) > 0
              ? europeStock
              : totalStock !== undefined
                ? totalStock
                : (ukStock ?? europeStock);
      }
    } else {
      const resolved = resolveFeedStock(record);
      stockCode = resolved.statusCode;
      quantity = resolved.quantity;
      fromFeed = resolved.fromFeed;
    }

    if (!fromFeed) {
      skipped.push({ line, sku, reason: "no stock figure in this row — stock left untouched." });
      return;
    }

    const update = {
      sku,
      status: mapFeedStockToStatus(stockCode),
      stockCode,
      line,
    };
    if (quantity !== undefined) update.quantity = quantity;
    if (ukStock !== undefined) update.ukStock = ukStock;
    if (europeStock !== undefined) update.europeStock = europeStock;
    if (totalStock !== undefined) update.totalStock = totalStock;
    updates.push(update);
  });

  // Duplicate SKU in one file: the LAST row wins (later row supersedes).
  const bySku = new Map();
  for (const u of updates) {
    if (bySku.has(u.sku)) {
      skipped.push({
        line: bySku.get(u.sku).line,
        sku: u.sku,
        reason: `duplicate sku in file — superseded by line ${u.line}.`,
      });
    }
    bySku.set(u.sku, u);
  }

  return {
    shape: isWolfrace ? "wolfrace" : "generic",
    hasStockColumns,
    rowCount: rows.length - 1,
    updates: [...bySku.values()],
    skipped,
  };
}

/* ── Supabase REST update ─────────────────────────────────────────────────── */

function trimBase(url) {
  return String(url ?? "").trim().replace(/\/+$/, "");
}

/**
 * PATCH one product's stock_status by SKU. The SKU lives in `specs.supplierId`
 * (the products table has no sku column), so the filter is the PostgREST JSON
 * path `specs->>supplierId=eq.<sku>`. Returns the number of matched rows.
 */
export async function patchStockStatus({ baseUrl, serviceKey, sku, status, fetchImpl = fetch, nowIso }) {
  const url = `${trimBase(baseUrl)}/rest/v1/products?specs->>supplierId=eq.${encodeURIComponent(sku)}`;
  const body = { stock_status: status };
  if (nowIso) body.updated_at = nowIso;
  const res = await fetchImpl(url, {
    method: "PATCH",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${String(text).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  let rows = [];
  try {
    rows = text ? JSON.parse(text) : [];
  } catch {
    rows = [];
  }
  return Array.isArray(rows) ? rows.length : 0;
}

/* ── Run ──────────────────────────────────────────────────────────────────── */

function archiveFile(dir, name, now) {
  const processedDir = path.join(dir, "processed");
  fs.mkdirSync(processedDir, { recursive: true });
  let dest = path.join(processedDir, name);
  if (fs.existsSync(dest)) {
    const stamp = now
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z");
    const base = name.replace(/\.csv$/i, "");
    dest = path.join(processedDir, `${base}.${stamp}.csv`);
  }
  fs.renameSync(path.join(dir, name), dest);
  return path.relative(dir, dest);
}

/**
 * Process every CSV in `dir`. Dry-run unless `apply` is true (APPLY=1).
 * Returns a report; throws on fatal errors (missing dir, APPLY without creds).
 */
export async function runSync(options = {}) {
  const dir = path.resolve(options.dir ?? DEFAULT_DIR);
  const apply = options.apply ?? process.env.APPLY === "1";
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowFn = options.now ?? (() => new Date());
  const log = options.log ?? ((line) => console.log(line));

  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Stock directory not found: ${dir}`);
  }

  const baseUrl = trimBase(env.SUPABASE_URL);
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();

  if (apply && (!baseUrl || !serviceKey)) {
    throw new Error(
      "APPLY=1 requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment. Nothing was written and no files were moved.",
    );
  }

  const report = {
    mode: apply ? "APPLY" : "DRY_RUN",
    dir,
    files: [],
    updates: 0,
    matched: 0,
    unmatched: [],
    failed: 0,
    archived: 0,
  };

  const fileNames = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && /\.csv$/i.test(d.name))
    .map((d) => d.name)
    .sort();

  const out = [];
  const say = (line) => {
    out.push(line);
    log(line);
  };

  if (!apply) {
    say("stock-sync DRY RUN — no changes written (set APPLY=1 to update Supabase).");
  } else {
    say("stock-sync APPLY — updating Supabase products.stock_status.");
  }
  say(`dir: ${dir}`);

  if (fileNames.length === 0) {
    say("No CSV files found. Nothing to do.");
  }

  for (const name of fileNames) {
    const filePath = path.join(dir, name);
    const stat = fs.statSync(filePath);
    const fileReport = {
      name,
      shape: "empty",
      rows: 0,
      updates: 0,
      matched: 0,
      unmatched: [],
      failed: 0,
      archived: null,
      skipped: 0,
    };

    if (stat.size === 0) {
      fileReport.failed = 1;
      report.failed += 1;
      fileReport.error = "empty file — left in place for the next run.";
      say(`— ${name}: empty file, left in place.`);
      report.files.push(fileReport);
      continue;
    }

    let parsed;
    try {
      parsed = parseStockCsv(fs.readFileSync(filePath, "utf8"));
    } catch (e) {
      fileReport.failed = 1;
      report.failed += 1;
      fileReport.error = `unreadable: ${e.message}`;
      say(`— ${name}: unreadable (${e.message}), left in place.`);
      report.files.push(fileReport);
      continue;
    }

    fileReport.shape = parsed.shape;
    fileReport.rows = parsed.rowCount;
    fileReport.updates = parsed.updates.length;
    fileReport.skipped = parsed.skipped.length;
    const label =
      parsed.shape === "wolfrace"
        ? "Wolfrace UK/Europe/Total stock columns"
        : parsed.shape === "generic"
          ? "generic stock/qty columns"
          : "empty";
    say(`— ${name} (${label})`);
    if (!parsed.hasStockColumns) {
      say("  no stock column in this feed — stock left untouched.");
    }

    let fatal = null;
    if (apply) {
      const now = nowFn();
      const nowIso = now.toISOString();
      for (const u of parsed.updates) {
        try {
          const matched = await patchStockStatus({
            baseUrl,
            serviceKey,
            sku: u.sku,
            status: u.status,
            fetchImpl,
            nowIso,
          });
          if (matched === 0) {
            fileReport.unmatched.push({ sku: u.sku, status: u.status });
            report.unmatched.push({ file: name, sku: u.sku, status: u.status });
            say(`  ! ${u.sku} → ${u.status} (no product matched)`);
          } else {
            fileReport.matched += matched;
            report.matched += matched;
            say(`  ✓ ${u.sku} → ${u.status} (matched ${matched})`);
            if (matched > 1) {
              say(`    warning: ${matched} products share specs.supplierId="${u.sku}" — all updated.`);
            }
          }
        } catch (e) {
          fileReport.failed += 1;
          report.failed += 1;
          say(`  ✗ ${u.sku} → ${u.status} FAILED: ${e.message}`);
          if (e.status === 401 || e.status === 403) {
            fatal = e;
            break;
          }
        }
      }

      if (fatal) {
        fileReport.error = `authentication failed (${fatal.message}) — file left in place.`;
        report.files.push(fileReport);
        say(`Aborted: Supabase rejected the service key. Files left in place.`);
        break;
      }

      if (fileReport.failed === 0) {
        fileReport.archived = archiveFile(dir, name, now);
        report.archived += 1;
        say(`  archived → ${fileReport.archived}`);
      } else {
        say(`  ${fileReport.failed} update(s) failed — file left in place for the next run.`);
      }
    } else {
      for (const u of parsed.updates) {
        const counts =
          parsed.shape === "wolfrace"
            ? `  [UK ${u.ukStock ?? "—"}, EU ${u.europeStock ?? "—"}, Total ${u.totalStock ?? "—"}]`
            : u.quantity !== undefined
              ? `  [qty ${u.quantity}]`
              : "";
        say(`  ${u.sku} → ${u.status}${counts}`);
      }
    }

    for (const s of parsed.skipped) {
      say(`  skipped line ${s.line}${s.sku ? ` (${s.sku})` : ""}: ${s.reason}`);
    }

    report.updates += parsed.updates.length;
    report.files.push(fileReport);
  }

  const summary = `${fileNames.length} file(s), ${report.updates} planned update(s), ${report.matched} matched row(s), ${report.unmatched.length} unmatched, ${report.failed} failed, ${report.archived} archived`;
  say(
    apply
      ? `Summary: ${summary}.`
      : `Summary: ${summary}. Nothing written (dry run).`,
  );

  if (apply) {
    const ts = nowFn().toISOString();
    const lines = [
      `[${ts}] ${report.mode} dir=${dir} files=${fileNames.length} updates=${report.updates} matched=${report.matched} unmatched=${report.unmatched.length} failed=${report.failed} archived=${report.archived}`,
      ...report.files.map(
        (f) =>
          `  file=${f.name} shape=${f.shape} rows=${f.rows} updates=${f.updates} matched=${f.matched} unmatched=${f.unmatched.length} failed=${f.failed} archived=${f.archived ?? "no"}${f.error ? ` error="${f.error.replace(/"/g, "'")}"` : ""}`,
      ),
    ];
    try {
      fs.appendFileSync(path.join(dir, "sync.log"), `${lines.join("\n")}\n`);
    } catch (e) {
      say(`warning: could not append sync.log: ${e.message}`);
    }
  }

  return report;
}

/* ── CLI ──────────────────────────────────────────────────────────────────── */

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dir = process.argv[2] ?? DEFAULT_DIR;
  runSync({ dir })
    .then((report) => {
      if (report.failed > 0) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(`stock-sync: ${err.message}`);
      process.exitCode = 1;
    });
}
