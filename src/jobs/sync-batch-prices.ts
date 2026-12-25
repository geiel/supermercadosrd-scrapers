#!/usr/bin/env node

import { appendFileSync, writeFileSync } from "node:fs";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  BATCH_PRICE_SHOP_IDS,
  batchLookupKeys,
  batchPriceRowCondition,
  chunkBatchRows,
  matchSirenaProducts,
  matchSkuItems,
  splitBatchChunk,
  type BatchChunk,
  type BatchPriceShopId,
} from "../batch-price-sync.js";
import {
  applyScrapeResultsBatch,
  type ShopPriceRow,
} from "../db/apply-scrape-result.js";
import type { PurchaseTerms } from "../purchase-terms.js";
import { closeDb, db } from "../db/client.js";
import { applyStockSignalsBatch } from "../db/offer-stock.js";
import { revalidateProduct } from "../db/revalidate-product.js";
import {
  products,
  productsShopsLocations,
  productsShopsPrices,
  shopLocations,
} from "../db/schema.js";
import { error, notFound, SHOP_NAMES } from "../result.js";
import { scrapePrice } from "../scrape-price.js";
import { fetchJumboProductsBySkus, toJumboPriceResult } from "../shops/jumbo.js";
import { fetchMercaJumboProductsBySkus } from "../shops/merca-jumbo-shared.js";
import { MAGENTO_EMPTY_ITEMS_REASON } from "../shops/magento-graphql-batch.js";
import { toMercaJumboPriceResult } from "../shops/merca-jumbo.js";
import {
  fetchNacionalGraphqlPricesBySkus,
  toNacionalGraphqlPriceResult,
} from "../shops/nacional.js";
import {
  fetchCcnRestProductsBySkus,
  isCcnStockShop,
  toCcnEmptyListingResult,
  toCcnLeftOutResult,
} from "../shops/ccn-rest-stock.js";
import { toSirenaVtexPriceResult } from "../shops/sirena.js";
import {
  CCN_MAX_BRANCHES_PER_REQUEST,
  CCN_PRODUCTS_PER_BRANCH_REQUEST,
  fetchCcnBranches,
  isCcnBranchShop,
  selectCcnBranchRows,
  silentCcnBranches,
} from "../shops/ccn-branches.js";
import {
  fetchSirenaBranches,
  selectBranchRows,
  sirenaProductsPerSimulation,
} from "../shops/sirena-branches.js";
import {
  fetchSirenaVtexProductsByFilter,
  sirenaVtexPricedSkuId,
  SIRENA_VTEX_MAX_SEARCH_RESULTS,
  type SirenaVtexFilterField,
} from "../sirena-vtex.js";
import type {
  FetchWithRetryConfig,
  ScrapePriceResult,
  ScrapePriceSuccess,
} from "../types.js";
import { mapWithConcurrency, randomDelay } from "../utils.js";

// Refreshes every Sirena (VTEX), Nacional, Jumbo and Merca Jumbo price with
// batched lookups: one request prices up to 50 products (~1,000 requests for
// ~50k rows, where the per-product batch spent one request per row). Nacional,
// Jumbo and Merca Jumbo leave products with no stock out of GraphQL: one REST
// request per 50 of those rows marks them out of stock online or hides the ones
// the store dropped. Other products a batch leaves out are looked up one by one
// with the single scrapers, so a visible price is only hidden on the same
// evidence as before. Hidden rows are
// rechecked once a day. It runs on its own schedule; the per-product batch and
// the deals job skip these rows.
//
// Sirena's branches are read after its prices, a part of the rows per run:
// each offer about twice a day (see SIRENA_BRANCH_*). Nacional's and Jumbo's
// are all read in the first run after 5:00 and after 13:00 (ccn-branches.ts).

// Each backend gets one request at a time. Nacional, Merca Jumbo and Jumbo are
// the same Magento servers, so they share a queue; Sirena has its own.
const HOST_GROUPS: BatchPriceShopId[][] = [[1], [2, 7, 3]];

// Statuses that mean the backend is pushing back: stop asking it this run.
const BACKOFF_REASONS = new Set(["http_403", "http_429", "http_503"]);
// A 403 is one store's front door refusing this runner, not the shared
// servers struggling: it stops only that store. From 2026-12-14 Nacional's CDN
// refused GitHub's runners after a few requests while jumbo.com.do kept
// answering, and stopping the whole queue left Jumbo and Merca Jumbo unpriced.
// 429 and 503 still stop the queue.
const SHOP_ONLY_BACKOFF_REASONS = new Set(["http_403"]);
const MAX_CONSECUTIVE_FAILURES = 3;

// --hidden-recheck-hours lowers it for one run, to bring back products hidden
// by mistake without waiting a day.
const HIDDEN_RECHECK_HOURS = 24;

// ~13,500 offers in runs of 2,400 every 2 hours: about 12 hours per round,
// ~300 requests per run.
const SIRENA_BRANCH_MIN_AGE_HOURS = 10;
const SIRENA_BRANCH_ROWS_PER_RUN = 2400;
// Three rounds missed: the branches shown are too old.
const BRANCH_MAX_AGE_HOURS = 36;
// Some offers without an answer are asked again every run; the run fails when
// this share of the asked ones has none (and at least this many), or too many
// are too old.
const BRANCH_MAX_UNANSWERED_SHARE = 0.05;
const BRANCH_MIN_UNANSWERED_TO_FAIL = 50;
const BRANCH_MAX_STALE = 200;
const BRANCH_PAGE_REFRESH_MINUTES = 10;

function parseArgs(argv: string[]) {
  const args = new Map<string, string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      continue;
    }

    const value = argv[i + 1];
    if (!value || value.startsWith("--")) {
      args.set(token, "true");
      continue;
    }

    args.set(token, value);
    i += 1;
  }

  return args;
}

function parseNumberArg(args: Map<string, string>, key: string, fallback: number) {
  const raw = args.get(key);
  if (!raw) {
    return fallback;
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid numeric value for ${key}: ${raw}`);
  }

  return parsed;
}

function parseOptionalIntegerArg(args: Map<string, string>, key: string) {
  const raw = args.get(key);
  if (!raw) {
    return null;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid integer value for ${key}: ${raw}`);
  }

  return parsed;
}

const productIsActive = or(isNull(products.deleted), eq(products.deleted, false));
const priceIsVisible = or(
  isNull(productsShopsPrices.hidden),
  eq(productsShopsPrices.hidden, false)
);

async function loadShopRows(
  shopId: BatchPriceShopId,
  productId: number | null,
  limit: number | null,
  hiddenRecheckHours: number
) {
  const query = db
    .select({
      productId: productsShopsPrices.productId,
      shopId: productsShopsPrices.shopId,
      url: productsShopsPrices.url,
      api: productsShopsPrices.api,
      locationId: productsShopsPrices.locationId,
      currentPrice: productsShopsPrices.currentPrice,
      regularPrice: productsShopsPrices.regularPrice,
      purchaseMode: productsShopsPrices.purchaseMode,
      purchaseUnit: productsShopsPrices.purchaseUnit,
      minimumPurchaseQuantity: productsShopsPrices.minimumPurchaseQuantity,
      purchaseQuantityIncrement: productsShopsPrices.purchaseQuantityIncrement,
      maximumPurchaseQuantity: productsShopsPrices.maximumPurchaseQuantity,
      priceReferenceQuantity: productsShopsPrices.priceReferenceQuantity,
      purchaseTermsSource: productsShopsPrices.purchaseTermsSource,
      purchaseTermsEvidence: productsShopsPrices.purchaseTermsEvidence,
      updateAt: productsShopsPrices.updateAt,
      hidden: productsShopsPrices.hidden,
      outOfStockOnline: productsShopsPrices.outOfStockOnline,
      presentation: sql<string>`product_measurement_label(${products.id})`,
    })
    .from(productsShopsPrices)
    .innerJoin(products, eq(productsShopsPrices.productId, products.id))
    .where(
      and(
        eq(productsShopsPrices.shopId, shopId),
        productIsActive,
        batchPriceRowCondition,
        productId === null
          ? or(
              priceIsVisible,
              isNull(productsShopsPrices.updateAt),
              sql`${productsShopsPrices.updateAt} < now() - (${hiddenRecheckHours}::float8 * interval '1 hour')`
            )
          : eq(productsShopsPrices.productId, productId)
      )
    )
    .orderBy(sql`${productsShopsPrices.updateAt} asc nulls first`, asc(productsShopsPrices.productId));

  return (limit === null ? await query : await query.limit(limit)) as ShopPriceRow[];
}

async function findStaleVisibleRows(maxAgeHours: number, shopIds: BatchPriceShopId[]) {
  return db
    .select({
      productId: productsShopsPrices.productId,
      shopId: productsShopsPrices.shopId,
      url: productsShopsPrices.url,
      updateAt: productsShopsPrices.updateAt,
    })
    .from(productsShopsPrices)
    .innerJoin(products, eq(productsShopsPrices.productId, products.id))
    .where(
      and(
        inArray(productsShopsPrices.shopId, shopIds),
        productIsActive,
        batchPriceRowCondition,
        priceIsVisible,
        or(
          isNull(productsShopsPrices.updateAt),
          sql`${productsShopsPrices.updateAt} < now() - (${maxAgeHours}::float8 * interval '1 hour')`
        )
      )
    )
    .orderBy(sql`${productsShopsPrices.updateAt} asc nulls first`);
}

// Rows that stay hidden only get their check time moved, without a page
// revalidation, so they wait another day before the next check.
async function touchHiddenRows(shopId: BatchPriceShopId, rows: ShopPriceRow[]) {
  const productIds = rows.map((row) => row.productId);
  for (let index = 0; index < productIds.length; index += 500) {
    await db
      .update(productsShopsPrices)
      .set({ updateAt: new Date() })
      .where(
        and(
          eq(productsShopsPrices.shopId, shopId),
          inArray(productsShopsPrices.productId, productIds.slice(index, index + 500)),
          eq(productsShopsPrices.hidden, true)
        )
      );
  }
}

// The stores whose branches are read after the prices. Merca Jumbo's come
// with them.
function readsBranches(shopId: BatchPriceShopId) {
  return shopId === 1 || isCcnBranchShop(shopId);
}

// The branches to ask, and when each offer's were last read.
async function loadBranchState(shopId: BatchPriceShopId) {
  const active = await db
    .select({ externalId: shopLocations.externalId })
    .from(shopLocations)
    .where(and(eq(shopLocations.shopId, shopId), eq(shopLocations.active, true)))
    .orderBy(asc(shopLocations.id));
  const read = await db
    .select({
      productId: productsShopsLocations.productId,
      readAt: sql<number>`(extract(epoch from max(${productsShopsLocations.observedAt})) * 1000)::float8`,
    })
    .from(productsShopsLocations)
    .where(eq(productsShopsLocations.shopId, shopId))
    .groupBy(productsShopsLocations.productId);

  return {
    codes: active.map((branch) => branch.externalId),
    readAt: new Map(read.map((row) => [row.productId, row.readAt])),
  };
}

async function countStaleBranches(shopIds: BatchPriceShopId[]) {
  const [row] = await db
    .select({ count: sql<number>`count(distinct ${productsShopsPrices.productId})::int` })
    .from(productsShopsPrices)
    .innerJoin(products, eq(productsShopsPrices.productId, products.id))
    .innerJoin(
      productsShopsLocations,
      and(
        eq(productsShopsLocations.productId, productsShopsPrices.productId),
        eq(productsShopsLocations.shopId, productsShopsPrices.shopId)
      )
    )
    .innerJoin(shopLocations, eq(shopLocations.id, productsShopsLocations.locationId))
    .where(
      and(
        inArray(productsShopsPrices.shopId, shopIds),
        eq(shopLocations.active, true),
        productIsActive,
        batchPriceRowCondition,
        priceIsVisible,
        sql`${productsShopsLocations.observedAt} < now() - (${BRANCH_MAX_AGE_HOURS}::float8 * interval '1 hour')`
      )
    );
  return row.count;
}

type ChunkOutcome =
  | {
      ok: true;
      results: Map<ShopPriceRow, ScrapePriceResult>;
      // Sirena: the SKU each row was priced with, to ask its branches.
      skuIds?: Map<ShopPriceRow, string | null>;
      // Magento stores: every SKU the response listed (valid or not), and
      // whether it listed all it counted. Only a row whose SKUs a complete
      // response did not list at all is out of stock or gone.
      listed?: Set<string>;
      complete?: boolean;
    }
  | { ok: false; reason: string };

function magentoListing(lookup: {
  items: Map<string, unknown>;
  totalCount: number | null;
  hasErrors: boolean;
  itemsListed: boolean;
}) {
  return {
    listed: new Set(lookup.items.keys()),
    // Only an explicit list and count, matched by the items and with no
    // errors, makes an absence mean something.
    complete:
      lookup.itemsListed &&
      !lookup.hasErrors &&
      lookup.totalCount !== null &&
      lookup.totalCount <= lookup.items.size,
  };
}

function mapResults<T>(
  matches: Map<ShopPriceRow, T>,
  toResult: (item: T, row: ShopPriceRow) => ScrapePriceResult
) {
  return new Map(
    [...matches].map(([row, item]) => [row, toResult(item, row)] as const)
  );
}

async function priceChunk(
  shopId: BatchPriceShopId,
  chunk: BatchChunk,
  requestConfig: FetchWithRetryConfig
): Promise<ChunkOutcome> {
  switch (shopId) {
    case 1: {
      const lookup = await fetchSirenaVtexProductsByFilter(
        chunk.group as SirenaVtexFilterField,
        chunk.keys,
        requestConfig
      );
      if (!lookup.ok) {
        return lookup;
      }

      const matches = matchSirenaProducts(chunk.rows, lookup.products);
      return {
        ok: true,
        results: mapResults(matches, toSirenaVtexPriceResult),
        skuIds: new Map(
          [...matches].map(([row, product]) => [row, sirenaVtexPricedSkuId(product)])
        ),
      };
    }
    case 2: {
      const lookup = await fetchNacionalGraphqlPricesBySkus(chunk.keys, requestConfig);
      if (!lookup.ok) {
        return lookup;
      }

      return {
        ok: true,
        results: mapResults(matchSkuItems(chunk.rows, lookup.items), (item) =>
          toNacionalGraphqlPriceResult(item)
        ),
        ...magentoListing(lookup),
      };
    }
    case 3: {
      const lookup = await fetchJumboProductsBySkus(chunk.keys, requestConfig);
      if (!lookup.ok) {
        return lookup;
      }

      return {
        ok: true,
        results: mapResults(
          matchSkuItems(chunk.rows, lookup.items),
          toJumboPriceResult
        ),
        ...magentoListing(lookup),
      };
    }
    case 7: {
      const lookup = await fetchMercaJumboProductsBySkus(
        { skus: chunk.keys, api: chunk.rows[0].api },
        requestConfig
      );
      if (!lookup.ok) {
        return lookup;
      }

      return {
        ok: true,
        results: mapResults(
          matchSkuItems(chunk.rows, lookup.items),
          toMercaJumboPriceResult
        ),
        ...magentoListing(lookup),
      };
    }
  }
}

function toScrapeInput(shopId: BatchPriceShopId, row: ShopPriceRow) {
  return {
    shopId,
    url: row.url,
    api: row.api,
    locationId: row.locationId,
    presentation: row.presentation,
    purchaseMode: row.purchaseMode,
    purchaseUnit: row.purchaseUnit,
  };
}

function describeResult(result: ScrapePriceResult) {
  return result.status === "ok" ? "ok" : `${result.status}:${result.reason}`;
}

function describeTerms(terms: PurchaseTerms | null | undefined) {
  if (terms === undefined) {
    return "keep";
  }

  return terms === null
    ? null
    : `${terms.mode}:${terms.unit}:${Number(terms.minimum)}:${Number(terms.increment)}:${terms.source}`;
}

function priceChanged(row: ShopPriceRow, result: ScrapePriceResult) {
  return (
    result.status === "ok" &&
    (Number(row.currentPrice) !== Number(result.currentPrice) ||
      Number(row.regularPrice ?? 0) !== Number(result.regularPrice ?? 0))
  );
}

function writeReportLine(path: string | null, line: Record<string, unknown>) {
  if (path) {
    appendFileSync(path, `${JSON.stringify(line)}\n`);
  }
}

function writeStepSummary(lines: string[]) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, `${lines.join("\n")}\n`);
  }
}

type ShopReport = {
  shopId: BatchPriceShopId;
  rows: number;
  batchRequests: number;
  batchFound: number;
  lookups: number;
  // REST requests that sorted rows GraphQL left out into out of stock or gone.
  stockRequests: number;
  // Sirena, Nacional and Jumbo: requests that asked every branch, and the offers they answered.
  branchRequests: number;
  branchRows: number;
  branchUnanswered: number;
  hiddenUnchanged: number;
  // Batches the store counted products for but listed none of.
  emptyBatches: number;
  priceChanges: number;
  minutes: number;
  outcomes: Map<string, number>;
  // Systemic problems: a stopped backend, skipped rows, the lookup limit.
  failures: string[];
  // One product the store cannot serve (isolated by splitting) or a failed
  // single lookup. A few are reported; many fail the run.
  rowFailures: string[];
};

type RunOptions = {
  dryRun: boolean;
  batchSize: number;
  maxLookups: number;
  maxBranchRows: number;
  maxSplitRequests: number;
  concurrency: number;
  delayMinMs: number;
  delayMaxMs: number;
  requestConfig: FetchWithRetryConfig;
  hiddenRecheckHours: number;
  productId: number | null;
  limit: number | null;
  // One JSON line per priced row, appended as the run goes.
  reportPath: string | null;
};

/** Asks for these pages again until the time is up; the rest refresh on their own within 24 h. */
async function refreshPages(productIds: number[], concurrency: number) {
  const until = Date.now() + BRANCH_PAGE_REFRESH_MINUTES * 60_000;
  let left = 0;
  await mapWithConcurrency(productIds, concurrency, async (productId) => {
    if (Date.now() < until) {
      await revalidateProduct(productId);
    } else {
      left += 1;
    }
  });
  if (productIds.length > 0) {
    console.log(`[BRANCHES] pages refreshed: ${productIds.length - left}, left for their daily refresh: ${left}`);
  }
}

async function syncHostGroup(shopIds: BatchPriceShopId[], options: RunOptions) {
  const reports: ShopReport[] = [];
  let requestCount = 0;
  let consecutiveFailures = 0;
  let stoppedReason: string | null = null;
  // Set by a backoff that concerns only the store being priced; cleared for
  // the next store.
  let shopStoppedReason: string | null = null;
  const shopStops: string[] = [];
  const halted = () => stoppedReason !== null || shopStoppedReason !== null;
  // Isolating one broken product costs ~10 requests. A backend that fails
  // every request without a 503 would otherwise be split row by row, so each
  // shop stops splitting after this many requests in a run (and three failed
  // batches in a row stop the whole queue).
  let splitRequests = 0;

  async function paceRequest() {
    if (requestCount > 0) {
      await randomDelay(options.delayMinMs, options.delayMaxMs);
    }

    requestCount += 1;
  }

  // Requests that split a failed batch do not count toward the consecutive
  // failures: one broken product fails every half that holds it.
  function recordRequest(reason: string | null, countsTowardStop = true) {
    if (reason === null) {
      if (countsTowardStop) {
        consecutiveFailures = 0;
      }
      return;
    }

    if (SHOP_ONLY_BACKOFF_REASONS.has(reason)) {
      shopStoppedReason = reason;
      return;
    }

    if (BACKOFF_REASONS.has(reason)) {
      stoppedReason = reason;
      return;
    }

    if (countsTowardStop) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        stoppedReason = `${consecutiveFailures}_consecutive_failures:${reason}`;
      }
    }
  }

  // Writes one chunk while the next request is on its way. A failed write is
  // kept and rethrown at the end instead of crashing the run midway.
  let pendingWrites: Promise<void> = Promise.resolve();
  // Nacional's and Jumbo's branches change by the thousand in one write. Their
  // pages are refreshed at the end, so no other store's prices wait for them.
  const pagesToRefresh = new Set<number>();
  const writeErrors: unknown[] = [];
  const queueWrite = (task: () => Promise<unknown>) => {
    pendingWrites = pendingWrites
      .then(async () => {
        await task();
      })
      .catch((writeError) => {
        writeErrors.push(writeError);
      });
  };

  for (const shopId of shopIds) {
    const shopName = SHOP_NAMES[shopId];
    const shopStartedAt = Date.now();
    splitRequests = 0;
    shopStoppedReason = null;
    const rows = await loadShopRows(
      shopId,
      options.productId,
      options.limit,
      options.hiddenRecheckHours
    );
    const report: ShopReport = {
      shopId,
      rows: rows.length,
      batchRequests: 0,
      batchFound: 0,
      lookups: 0,
      stockRequests: 0,
      branchRequests: 0,
      branchRows: 0,
      branchUnanswered: 0,
      hiddenUnchanged: 0,
      emptyBatches: 0,
      priceChanges: 0,
      minutes: 0,
      outcomes: new Map(),
      failures: [],
      rowFailures: [],
    };
    reports.push(report);
    console.log(`[INFO] ${shopName} rows=${rows.length}`);

    const stillHidden: ShopPriceRow[] = [];
    // Nacional, Jumbo and Merca Jumbo: rows a good GraphQL response left out,
    // visible and hidden. Their REST check tells out of stock from gone.
    const leftOut: ShopPriceRow[] = [];
    // The ones of an empty listing: REST can only tell which of them are gone.
    const emptyListed = new Set<ShopPriceRow>();

    const branchState = readsBranches(shopId) ? await loadBranchState(shopId) : null;
    const branchRowsDue = branchState?.codes.length
      ? isCcnBranchShop(shopId)
        ? selectCcnBranchRows(rows, branchState.readAt, Date.now())
        : selectBranchRows(rows, branchState.readAt, {
            now: Date.now(),
            minAgeHours: SIRENA_BRANCH_MIN_AGE_HOURS,
            maxRows: options.maxBranchRows,
          })
      : null;
    const branchQueue: Array<{
      row: ShopPriceRow;
      skuId: string;
      result: ScrapePriceSuccess;
    }> = [];

    // Counts a row's outcome and writes its report line.
    const record = (row: ShopPriceRow, result: ScrapePriceResult, source: string) => {
      const outcome = describeResult(result);
      report.outcomes.set(outcome, (report.outcomes.get(outcome) ?? 0) + 1);
      if (priceChanged(row, result)) {
        report.priceChanges += 1;
      }

      writeReportLine(options.reportPath, {
        shopId,
        productId: row.productId,
        hidden: Boolean(row.hidden),
        source,
        previous: [row.currentPrice, row.regularPrice],
        outcome,
        ...(result.status === "ok"
          ? {
              price: [result.currentPrice, result.regularPrice],
              terms: describeTerms(result.purchaseTerms),
            }
          : {}),
        previousTerms: row.purchaseTermsSource
          ? `${row.purchaseMode}:${row.purchaseUnit}:${Number(row.minimumPurchaseQuantity)}:${Number(row.purchaseQuantityIncrement)}:${row.purchaseTermsSource}`
          : null,
      });
    };

    // The SKU the store answered with; a Jumbo URL can hold more than one.
    const skuByRow = new Map<ShopPriceRow, string>();
    const skuOf = (row: ShopPriceRow) => skuByRow.get(row);
    const noteSkus = (chunkRows: ShopPriceRow[], items: { has(sku: string): boolean }) => {
      for (const row of chunkRows) {
        const sku = batchLookupKeys(row)?.keys.find((key) => items.has(key));
        if (sku) skuByRow.set(row, sku);
      }
    };

    const settle = (row: ShopPriceRow, priced: ScrapePriceResult, source: string) => {
      // Sirena's catalog «agotado online» is one branch's. An offer whose branches
      // were read keeps the flag they gave it.
      const result =
        shopId === 1 && priced.status === "ok" && branchRowsDue && branchState?.readAt.has(row.productId)
          ? { ...priced, outOfStockOnline: undefined }
          : priced;
      record(row, result, source);

      // Nacional and Jumbo: also the ones out of stock online, which the
      // branches often have.
      const sku = isCcnBranchShop(shopId) ? skuOf(row) : undefined;
      if (sku && result.status === "ok" && branchRowsDue?.has(row)) {
        branchQueue.push({ row, skuId: sku, result });
      }

      // An already hidden price that is still unavailable needs no write.
      if (row.hidden && result.status !== "ok") {
        stillHidden.push(row);
        return null;
      }

      return [row, result] as const;
    };

    const writeResults = (writes: Array<readonly [ShopPriceRow, ScrapePriceResult]>) => {
      if (options.dryRun || writes.length === 0) {
        return;
      }

      queueWrite(() =>
        applyScrapeResultsBatch(writes, { concurrency: options.concurrency })
      );
    };

    const batchable: Array<{ row: ShopPriceRow; lookup: NonNullable<ReturnType<typeof batchLookupKeys>> }> = [];
    const unbatchable: ShopPriceRow[] = [];
    const missing: ShopPriceRow[] = [];
    for (const row of rows) {
      const lookup = batchLookupKeys(row);
      if (lookup) {
        batchable.push({ row, lookup });
      } else if (shopId === 1) {
        // The row condition already leaves these out; if one slips through,
        // it gets a paced single lookup.
        missing.push(row);
      } else {
        unbatchable.push(row);
      }
    }

    // A Nacional, Jumbo or Merca Jumbo row without a SKU in its URL cannot be
    // priced at all: the single scraper reports the same error it does today
    // without sending a request, so it needs no pacing.
    const writesWithoutRequests = [];
    for (const row of unbatchable) {
      const write = settle(row, await scrapePrice(toScrapeInput(shopId, row)), "no_request");
      if (write) {
        writesWithoutRequests.push(write);
      }
    }
    writeResults(writesWithoutRequests);

    // Merca Jumbo prices twice as many per request: each batch takes a second
    // request for the branches past the first 11 (merca-jumbo-shared.ts).
    const maxKeys =
      shopId === 1
        ? Math.min(options.batchSize, SIRENA_VTEX_MAX_SEARCH_RESULTS)
        : shopId === 7
          ? options.batchSize * 2
          : options.batchSize;

    // A request that fails for any reason but backoff is split in two and
    // each half is asked again, down to single rows. A product that breaks
    // the store's query (Magento "Internal server error", VTEX HTTP 500) then
    // fails only its own row; a passing error is simply retried in halves.
    const queue = chunkBatchRows(batchable, maxKeys).map((chunk) => ({
      chunk,
      split: false,
    }));
    while (queue.length > 0) {
      const { chunk, split } = queue.shift()!;
      if (halted()) {
        report.failures.push(`skipped_${chunk.rows.length}_rows`);
        continue;
      }

      await paceRequest();
      report.batchRequests += 1;
      if (split) {
        splitRequests += 1;
      }
      const outcome = await priceChunk(shopId, chunk, options.requestConfig);
      // An empty listing is this store view's problem, not the shared
      // Magento servers': it must not stop Jumbo or Merca Jumbo.
      const emptyItems = !outcome.ok && outcome.reason === MAGENTO_EMPTY_ITEMS_REASON;
      recordRequest(outcome.ok || emptyItems ? null : outcome.reason, !split);

      if (!outcome.ok) {
        console.error(
          `[ERROR] ${shopName} batch of ${chunk.rows.length} rows failed${split ? " (split)" : ""} reason=${outcome.reason} ${chunk.group}=${chunk.keys.join(",")}`
        );
        if (BACKOFF_REASONS.has(outcome.reason)) {
          report.failures.push(outcome.reason);
          continue;
        }

        // Splitting cannot help when the store lists nothing. Visible rows
        // get the REST check, which hides only the ones the store dropped: one
        // such batch can be delisted or just sold out products the search
        // index still counts. The single lookup would ask the same GraphQL.
        // Hidden rows are recorded but not settled, so the next run rechecks
        // them instead of waiting a day. Past the lookup limit the run already
        // fails: the rest keep their prices without asking REST.
        if (emptyItems) {
          report.emptyBatches += 1;
          for (const row of chunk.rows) {
            if (row.hidden || emptyListed.size > options.maxLookups) {
              record(row, error(shopId, outcome.reason, true, false), "batch");
            } else {
              leftOut.push(row);
              emptyListed.add(row);
            }
          }
          continue;
        }

        const halves = splitBatchChunk(chunk);
        if (halves && splitRequests + halves.length > options.maxSplitRequests) {
          report.failures.push(`split_limit_reached:${outcome.reason}`);
          continue;
        }
        if (halves) {
          queue.unshift(...halves.map((half) => ({ chunk: half, split: true })));
          continue;
        }

        // One row the store cannot price: keep its stored price.
        for (const row of chunk.rows) {
          report.rowFailures.push(`${row.productId}:${outcome.reason}`);
          settle(row, error(shopId, outcome.reason, true, false), "batch");
        }
        continue;
      }

      if (outcome.listed) noteSkus(chunk.rows, outcome.listed);
      const writes = [];
      for (const row of chunk.rows) {
        const result = outcome.results.get(row);
        if (!result) {
          // Left out of a good, complete response: Nacional, Jumbo and Merca
          // Jumbo rows get the REST stock check. A listed but unreadable item
          // or a truncated listing proves nothing: those rows, and other
          // stores', go the old way (visible ones get the single lookup,
          // hidden ones stay hidden until they show up again).
          const listedButUnread =
            outcome.listed !== undefined &&
            (batchLookupKeys(row)?.keys ?? []).some((key) => outcome.listed!.has(key));
          if (isCcnStockShop(shopId) && outcome.complete !== false && !listedButUnread) {
            leftOut.push(row);
          } else if (isCcnStockShop(shopId) && outcome.complete === false && !listedButUnread) {
            // A listing with errors or cut short proves nothing about what it
            // left out (and the single lookup would ask the same broken store
            // view): keep the stored price; a later complete run decides.
            record(row, error(shopId, "partial_listing", true, false), "batch");
          } else if (row.hidden) {
            stillHidden.push(row);
          } else {
            missing.push(row);
          }
          continue;
        }

        report.batchFound += 1;
        const skuId = outcome.skuIds?.get(row);
        if (skuId && result.status === "ok" && branchRowsDue && (row.hidden || branchRowsDue.has(row))) {
          branchQueue.push({ row, skuId, result });
        }
        const write = settle(row, result, "batch");
        if (write) {
          writes.push(write);
        }
      }
      writeResults(writes);
    }

    // These stores leave a product with no stock out of GraphQL. One REST
    // request per batch says, for each left-out row, whether the store still
    // sells it (out of stock online, priced as its page shows) or dropped it
    // (hidden). If REST fails, rows fall back to what they got before.
    if (isCcnStockShop(shopId)) {
      const stockChunks = chunkBatchRows(
        leftOut.flatMap((row) => {
          const lookup = batchLookupKeys(row);
          return lookup ? [{ row, lookup }] : [];
        }),
        options.batchSize
      );
      for (const chunk of stockChunks) {
        // Without a REST answer nothing is known: prices stay, nothing is
        // hidden, and hidden rows keep their check time so the next run
        // asks again. (The single lookups would hide what is only out of
        // stock: Jumbo's and Merca's ask GraphQL again.)
        const fallBack = (reason: string) => {
          for (const row of chunk.rows) {
            record(row, error(shopId, reason, true, false), "stock");
          }
        };
        if (halted()) {
          fallBack("skipped_stock_check");
          continue;
        }

        await paceRequest();
        report.stockRequests += 1;
        const lookup = await fetchCcnRestProductsBySkus(shopId, chunk.keys, options.requestConfig);
        recordRequest(lookup.ok ? null : lookup.reason);
        if (!lookup.ok) {
          console.error(
            `[ERROR] ${shopName} stock check of ${chunk.rows.length} rows failed reason=${lookup.reason}`
          );
          report.failures.push(`stock_check:${lookup.reason}`);
          fallBack(lookup.reason);
          continue;
        }

        const matches = matchSkuItems(chunk.rows, lookup.items);
        noteSkus(chunk.rows, lookup.items);
        const writes = [];
        for (const row of chunk.rows) {
          const keys = batchLookupKeys(row)?.keys ?? [];
          const item = matches.get(row);
          // A SKU REST listed but could not read says nothing; one it did not
          // list at all (in a complete answer) is gone.
          const result = item
            ? emptyListed.has(row)
              ? toCcnEmptyListingResult(shopId, item)
              : toCcnLeftOutResult(shopId, item)
            : keys.some((key) => lookup.items.has(key))
              ? error(shopId, "invalid_stock_item", false, false)
              : notFound(shopId, "product_not_found", true);
          if (result.status === "error") {
            record(row, result, "stock");
            continue;
          }
          const write = settle(row, result, "stock");
          if (write) writes.push(write);
        }
        writeResults(writes);
      }
    }

    // Single lookups, capped so a broken batch cannot turn into thousands of
    // requests.
    for (const row of missing) {
      if (halted()) {
        report.failures.push("skipped_lookup");
        continue;
      }

      if (report.lookups >= options.maxLookups) {
        report.failures.push("lookup_limit_reached");
        settle(row, error(shopId, "lookup_limit_reached", true, false), "lookup");
        continue;
      }

      await paceRequest();
      report.lookups += 1;
      const result = await scrapePrice(toScrapeInput(shopId, row), options.requestConfig);
      const failed = result.status === "error" && result.retryable;
      recordRequest(failed ? result.reason : null);
      if (failed) {
        report.rowFailures.push(`${row.productId}:lookup:${result.reason}`);
      }

      const write = settle(row, result, "lookup");
      if (write) {
        writeResults([write]);
      }
    }

    // The branches, once every price is on its way. Only the branch rows and
    // (Sirena) the flag are written, so a failure here leaves the prices alone.
    const tooManyBranches =
      isCcnBranchShop(shopId) && (branchState?.codes.length ?? 0) > CCN_MAX_BRANCHES_PER_REQUEST;
    if (tooManyBranches) {
      report.failures.push(`more_than_${CCN_MAX_BRANCHES_PER_REQUEST}_branches`);
    }
    if (branchState && branchQueue.length > 0 && !tooManyBranches) {
      const { codes } = branchState;
      const writeBranches = (items: Parameters<typeof applyStockSignalsBatch>[1]) => {
        if (options.dryRun) return;
        queueWrite(async () => {
          const { changedProductIds, failedProductIds } = await applyStockSignalsBatch(shopId, items);
          for (const productId of failedProductIds) {
            report.rowFailures.push(`${productId}:branches_write`);
          }
          if (isCcnBranchShop(shopId)) {
            for (const productId of changedProductIds) pagesToRefresh.add(productId);
            return;
          }
          await mapWithConcurrency([...changedProductIds], options.concurrency, revalidateProduct);
        });
      };
      // Nacional and Jumbo: written once all were read, to tell a branch that
      // stopped answering from products it does not carry.
      const ccnRead: Array<{ offer: ShopPriceRow; result: ScrapePriceSuccess }> = [];
      const perRequest = isCcnBranchShop(shopId)
        ? CCN_PRODUCTS_PER_BRANCH_REQUEST
        : sirenaProductsPerSimulation(codes.length);
      const groups: Array<{ group: typeof branchQueue; split: boolean }> = [];
      for (let index = 0; index < branchQueue.length; index += perRequest) {
        groups.push({ group: branchQueue.slice(index, index + perRequest), split: false });
      }
      let branchFailures = 0;
      while (groups.length > 0) {
        const { group, split } = groups.shift()!;
        if (halted()) {
          report.failures.push("skipped_branches");
          break;
        }

        await paceRequest();
        report.branchRequests += 1;
        if (split) {
          splitRequests += 1;
        }
        const skuIds = group.map((item) => item.skuId);
        const lookup = isCcnBranchShop(shopId)
          ? await fetchCcnBranches(shopId, skuIds, codes, options.requestConfig)
          : await fetchSirenaBranches(skuIds, codes, options.requestConfig);
        // No product answered by every branch: a branch is probably gone, and
        // three such answers in a row stop asking.
        const reason = !lookup.ok
          ? lookup.reason
          : lookup.branches.size === 0
            ? "no_product_answered"
            : null;
        // Nacional's branches must not stop the prices of Merca Jumbo and Jumbo,
        // next in this queue: three failures in a row end these branches only.
        const ownFailures = isCcnBranchShop(shopId);
        recordRequest(reason, !split && !ownFailures);
        if (ownFailures && !split) {
          branchFailures = reason === null ? 0 : branchFailures + 1;
        }
        if (!lookup.ok) {
          console.error(
            `[ERROR] ${shopName} branches of ${group.length} rows failed${split ? " (split)" : ""} reason=${lookup.reason}`
          );
          if (BACKOFF_REASONS.has(lookup.reason)) {
            report.failures.push(`branches:${lookup.reason}`);
          } else if (branchFailures >= MAX_CONSECUTIVE_FAILURES) {
            report.failures.push(`branches:${branchFailures}_consecutive_failures:${lookup.reason}`);
            break;
          } else if (group.length > 1 && splitRequests + 2 <= options.maxSplitRequests) {
            // As with prices: a passing error is asked again, and a product
            // that breaks the request ends up alone.
            const half = Math.ceil(group.length / 2);
            groups.unshift(
              { group: group.slice(0, half), split: true },
              { group: group.slice(half), split: true }
            );
          } else {
            report.branchUnanswered += group.length;
          }
          continue;
        }

        const items = group.flatMap(({ row, skuId, result }) => {
          const locations = lookup.branches.get(skuId);
          if (!locations) {
            report.branchUnanswered += 1;
            console.warn(
              `[BRANCHES] ${shopName} productId=${row.productId} sku=${skuId} unanswered: ${lookup.unanswered.get(skuId)?.slice(0, 3).join(", ")}`
            );
            return [];
          }
          return [{ offer: row, result: { ...result, outOfStockOnline: undefined, locations } }];
        });
        report.branchRows += items.length;
        for (const { offer, result } of items) {
          writeReportLine(options.reportPath, {
            shopId,
            productId: offer.productId,
            source: "branches",
            previousOutOfStockOnline: offer.outOfStockOnline,
            inStock: result.locations.filter((location) => location.available).length,
            branches: result.locations.length,
          });
        }
        if (isCcnBranchShop(shopId)) {
          ccnRead.push(...items);
        } else {
          writeBranches(items);
        }
      }

      if (ccnRead.length > 0) {
        // A few products (a retry) may well be missing from a small branch.
        const silent =
          ccnRead.length >= CCN_PRODUCTS_PER_BRANCH_REQUEST
            ? silentCcnBranches(codes, ccnRead.map((item) => item.result.locations ?? []))
            : [];
        if (silent.length === 0) {
          writeBranches(ccnRead);
        } else {
          // Closed or not answering: what was stored stays.
          report.failures.push(`silent_branches:${silent.join(",")}`);
        }
      }
    }

    if (
      report.branchUnanswered >
      Math.max(
        BRANCH_MIN_UNANSWERED_TO_FAIL,
        branchQueue.length * BRANCH_MAX_UNANSWERED_SHARE
      )
    ) {
      report.failures.push(`branches_unanswered_${report.branchUnanswered}`);
    }

    // A few empty batches settle by themselves; a store view that lists
    // nothing leaves its prices unchecked and must fail the run.
    if (emptyListed.size > options.maxLookups) {
      report.failures.push(`${MAGENTO_EMPTY_ITEMS_REASON}_in_${report.emptyBatches}_batches`);
    }

    report.hiddenUnchanged = stillHidden.length;
    report.minutes = (Date.now() - shopStartedAt) / 60000;
    console.log(
      `[INFO] ${shopName} done in ${report.minutes.toFixed(1)} min: ${report.batchRequests} batch requests, ${report.lookups} single lookups`
    );
    if (!options.dryRun && stillHidden.length > 0) {
      queueWrite(() => touchHiddenRows(shopId, stillHidden));
    }
    if (shopStoppedReason) {
      shopStops.push(`${shopName}:${shopStoppedReason}`);
    }
  }

  await pendingWrites;
  await refreshPages([...pagesToRefresh], options.concurrency);
  if (writeErrors.length > 0) {
    throw writeErrors[0];
  }

  return {
    reports,
    requestCount,
    stoppedReasons: [...shopStops, ...(stoppedReason ? [stoppedReason] : [])],
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dryRun = args.get("--dry-run") === "true";
  const targetShopId = parseOptionalIntegerArg(args, "--shop-id");
  if (
    targetShopId !== null &&
    !(BATCH_PRICE_SHOP_IDS as readonly number[]).includes(targetShopId)
  ) {
    throw new Error(`Unsupported shop id: ${targetShopId}`);
  }
  // A full run of some of the stores: Sirena runs on GitHub's runners, while
  // Nacional, Merca Jumbo and Jumbo run on a runner in the Dominican Republic
  // (Nacional's CDN refuses datacenter IPs since 2026-12-14). Unlike
  // --shop-id, it keeps the stale check, limited to these stores.
  const shopIdsArg = args.get("--shop-ids");
  const runShopIds: BatchPriceShopId[] = shopIdsArg
    ? shopIdsArg.split(",").map((value) => {
        const shopId = Number(value.trim());
        if (!(BATCH_PRICE_SHOP_IDS as readonly number[]).includes(shopId)) {
          throw new Error(`Unsupported shop id in --shop-ids: ${value}`);
        }
        return shopId as BatchPriceShopId;
      })
    : [...BATCH_PRICE_SHOP_IDS];

  const reportPath = args.get("--report") ?? null;
  const options: RunOptions = {
    dryRun,
    batchSize: parseNumberArg(args, "--batch-size", 50),
    maxLookups: parseNumberArg(args, "--max-lookups", 300),
    maxBranchRows: parseNumberArg(args, "--max-branch-rows", SIRENA_BRANCH_ROWS_PER_RUN),
    maxSplitRequests: parseNumberArg(args, "--max-split-requests", 50),
    concurrency: parseNumberArg(args, "--concurrency", 2),
    delayMinMs: parseNumberArg(args, "--delay-min", 1000),
    delayMaxMs: parseNumberArg(args, "--delay-max", 1500),
    requestConfig: {
      timeoutMs: parseNumberArg(args, "--timeout", 20000),
      maxRetries: parseNumberArg(args, "--retries", 3),
    },
    hiddenRecheckHours: parseNumberArg(args, "--hidden-recheck-hours", HIDDEN_RECHECK_HOURS),
    productId: parseOptionalIntegerArg(args, "--product-id"),
    limit: parseOptionalIntegerArg(args, "--limit"),
    reportPath,
  };
  if (reportPath) {
    writeFileSync(reportPath, "");
  }
  const maxAgeHours = parseNumberArg(args, "--max-age-hours", 6);
  // A handful of products the stores cannot serve is reported without failing
  // the run; more than this many means something broader is wrong.
  const maxRowFailures = parseNumberArg(args, "--max-row-failures", 25);
  const maxStaleRows = parseNumberArg(args, "--max-stale", 25);
  const partialRun =
    targetShopId !== null || options.productId !== null || options.limit !== null;

  const hostGroups = HOST_GROUPS.map((group) =>
    group.filter(
      (shopId) =>
        runShopIds.includes(shopId) && (targetShopId === null || shopId === targetShopId)
    )
  ).filter((group) => group.length > 0);

  console.log(
    `[INFO] batch price sync shops=${hostGroups.flat().join(",")} batchSize=${options.batchSize}${dryRun ? " (dry run: no database writes)" : ""}`
  );
  const startedAt = Date.now();
  const groups = await Promise.all(
    hostGroups.map((group) => syncHostGroup(group, options))
  );
  const elapsedMinutes = ((Date.now() - startedAt) / 60000).toFixed(1);

  const staleRows =
    dryRun || partialRun ? [] : await findStaleVisibleRows(maxAgeHours, hostGroups.flat());
  const staleBranches =
    dryRun || partialRun ? 0 : await countStaleBranches(hostGroups.flat().filter(readsBranches));
  const reports = groups.flatMap((group) => group.reports);
  const failures = reports.flatMap((report) =>
    report.failures.map((failure) => `${SHOP_NAMES[report.shopId]}:${failure}`)
  );
  const stopped = groups.flatMap((group) => group.stoppedReasons);
  const rowFailures = reports.flatMap((report) =>
    report.rowFailures.map((failure) => `${SHOP_NAMES[report.shopId]}:${failure}`)
  );

  const summary = [
    "### Batch price sync",
    "",
    `- Requests: ${groups.reduce((sum, group) => sum + group.requestCount, 0)} in ${elapsedMinutes} min${dryRun ? " (dry run)" : ""}`,
    ...reports.map((report) => {
      const outcomes = [...report.outcomes.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([outcome, count]) => `${outcome} ${count}`)
        .join(", ");
      return `- ${SHOP_NAMES[report.shopId]} (${report.minutes.toFixed(1)} min): ${report.rows} rows, ${report.batchRequests} batch requests (${report.batchFound} found${report.emptyBatches ? `, ${report.emptyBatches} listed nothing` : ""}), ${report.lookups} single lookups, ${report.stockRequests} stock checks, ${readsBranches(report.shopId) ? `${report.branchRequests} branch requests (${report.branchRows} offers, ${report.branchUnanswered} unanswered), ` : ""}${report.hiddenUnchanged} still hidden, ${report.priceChanges} price changes; ${outcomes}`;
    }),
    `- Stopped early: ${stopped.length ? stopped.join(", ") : "no"}`,
    `- Failures: ${failures.length}${failures.length ? ` (${[...new Set(failures)].slice(0, 10).join(", ")})` : ""}`,
    `- Products the store could not price: ${rowFailures.length}${rowFailures.length ? ` (${rowFailures.slice(0, 10).join(", ")})` : ""} (the run fails above ${maxRowFailures})`,
    `- Visible prices older than ${maxAgeHours}h: ${dryRun || partialRun ? "not checked" : staleRows.length} (the run fails above ${maxStaleRows})`,
    ...(staleBranches > 0
      ? [`- Offers whose branches are older than ${BRANCH_MAX_AGE_HOURS}h: ${staleBranches} (the run fails above ${BRANCH_MAX_STALE})`]
      : []),
  ];
  console.log(summary.join("\n"));
  writeStepSummary(summary);

  for (const row of staleRows.slice(0, 20)) {
    console.error(
      `[STALE] shopId=${row.shopId} productId=${row.productId} updateAt=${row.updateAt?.toISOString() ?? "never"} url=${row.url}`
    );
  }

  if (
    failures.length > 0 ||
    rowFailures.length > maxRowFailures ||
    staleRows.length > maxStaleRows ||
    staleBranches > BRANCH_MAX_STALE
  ) {
    throw new Error(
      `Batch price sync needs attention: failures=${failures.length} rowFailures=${rowFailures.length} stale=${staleRows.length} staleBranches=${staleBranches}`
    );
  }
}

void main()
  .then(async () => {
    await closeDb();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error("[ERROR] batch price sync failed", err);
    await closeDb();
    process.exit(1);
  });
