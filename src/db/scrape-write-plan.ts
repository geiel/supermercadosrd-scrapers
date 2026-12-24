import type { PurchaseTerms } from "../purchase-terms.js";
import { locationInStock } from "../result.js";
import type {
  ScrapeLocationAvailability,
  ScrapePriceResult,
  ScrapePriceSuccess,
} from "../types.js";
import { mapWithConcurrency } from "../utils.js";
import { productPriceStatesEqual } from "./product-price-history.js";
import type { ProductShopPriceRow } from "./schema.js";

export type ShopPriceRow = Pick<
  ProductShopPriceRow,
  | "productId"
  | "shopId"
  | "url"
  | "api"
  | "locationId"
  | "currentPrice"
  | "regularPrice"
  | "purchaseMode"
  | "purchaseUnit"
  | "minimumPurchaseQuantity"
  | "purchaseQuantityIncrement"
  | "maximumPurchaseQuantity"
  | "priceReferenceQuantity"
  | "purchaseTermsSource"
  | "updateAt"
  | "hidden"
> & {
  purchaseTermsEvidence?: ProductShopPriceRow["purchaseTermsEvidence"];
  outOfStockOnline?: boolean | null;
  presentation?: string | null;
};

export type OfferKey = { productId: number; shopId: number };
export type BranchRef = { id: number; active: boolean };
export type ScrapeWriteEntry = readonly [ShopPriceRow, ScrapePriceResult];

export type ApplyScrapeResultOptions = {
  /** Stock signals were already applied in a batch transaction. */
  skipStockSignals?: boolean;
  /** Whether the preceding batch stock sync changed anything visible. */
  stockChanged?: boolean;
};

export type OfferLocationValue = {
  productId: number;
  shopId: number;
  locationId: number;
  available: boolean;
  stock: string | null;
  currentPrice: string | null;
  regularPrice: string | null;
  observedAt: Date;
};

export type ExistingOfferLocationRow = {
  locationId: number;
  available: boolean;
  stock: string | null;
  currentPrice: string | null;
  regularPrice: string | null;
};

export function sameNumber(
  left: string | number | null,
  right: string | number | null
) {
  if (left === null || right === null) {
    return left === right;
  }
  return Number(left) === Number(right);
}

function sameNullableNumber(
  left: string | number | null | undefined,
  right: string | number | null | undefined
) {
  return sameNumber(left ?? null, right ?? null);
}

/**
 * Deterministic JSON serialization that sorts object keys recursively so values
 * read back from PostgreSQL jsonb (which reorders keys) compare equal to
 * freshly constructed JS objects.
 */
export function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableJsonStringify(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonStringify(v)}`).join(",")}}`;
}

const SHOPS_WITH_ONLINE_WAREHOUSE = new Set([2, 3]);
const CARREFOUR_SHOP_ID = 10;

/**
 * With branches, out of stock online is decided by the active ones only:
 * a closed branch's stock is no use to anyone (the page leaves it out too).
 * A store listing only closed branches has it nowhere one can buy.
 *
 * Nacional and Jumbo sell online from their own warehouse, so their branches
 * say nothing about it: the flag their site gives stands. Carrefour's offer is
 * Plaza Duarte's alone, so the other stores say nothing about it either.
 */
export function resolveEffectiveOutOfStockOnline(
  byCode: Map<string, ScrapeLocationAvailability>,
  ids: Map<string, BranchRef> | null,
  fallbackOutOfStockOnline: boolean | null | undefined,
  shopId?: number
): boolean | null | undefined {
  if (
    !ids ||
    byCode.size === 0 ||
    shopId === CARREFOUR_SHOP_ID ||
    (shopId !== undefined && SHOPS_WITH_ONLINE_WAREHOUSE.has(shopId))
  ) {
    return fallbackOutOfStockOnline;
  }

  const active = [...byCode.values()].filter(
    (location) => ids.get(location.externalId)?.active
  );
  return !active.some(locationInStock);
}

export function buildOfferLocationValues(
  offer: OfferKey,
  byCode: Map<string, ScrapeLocationAvailability>,
  ids: Map<string, BranchRef>,
  observedAt: Date
): OfferLocationValue[] {
  return [...byCode.values()].flatMap((location) => {
    const locationId = ids.get(location.externalId)?.id;
    return locationId === undefined
      ? []
      : [
          {
            productId: offer.productId,
            shopId: offer.shopId,
            locationId,
            available: location.available,
            stock: location.stock === null ? null : String(location.stock),
            currentPrice: location.currentPrice,
            regularPrice: location.regularPrice,
            observedAt,
          },
        ];
  });
}

/**
 * What the page says of a branch's units: none, few (3 or fewer) or some. The
 * count itself is never shown, and overnight it changes in most offers.
 */
function stockLevel(stock: string | number | null) {
  if (stock === null) return "some";
  const units = Number(stock);
  return units <= 0 ? "none" : units <= 3 ? "few" : "some";
}

/**
 * Whether the page must be refreshed. A branch's price is stored but shown
 * nowhere (2026-12-24), so it does not count: the first one of Sirena's 13,500
 * offers would refresh them all. Count it here if a page ever shows it.
 * Neither do inactive branches, which the page leaves out.
 */
export function diffOfferLocations(
  existing: readonly ExistingOfferLocationRow[],
  values: readonly OfferLocationValue[],
  branches: ReadonlyMap<string, BranchRef>
): { changed: boolean; staleLocationIds: number[] } {
  const before = new Map(existing.map((row) => [row.locationId, row]));
  const keepSet = new Set(values.map((value) => value.locationId));
  const staleLocationIds = existing
    .filter((row) => !keepSet.has(row.locationId))
    .map((row) => row.locationId);

  const inactive = new Set(
    [...branches.values()].filter((branch) => !branch.active).map((branch) => branch.id)
  );
  const changed =
    staleLocationIds.some((locationId) => !inactive.has(locationId)) ||
    values.some((value) => {
      if (inactive.has(value.locationId)) return false;
      const row = before.get(value.locationId);
      return (
        !row ||
        row.available !== value.available ||
        stockLevel(row.stock) !== stockLevel(value.stock)
      );
    });

  return { changed, staleLocationIds };
}

export type BranchPriceRecord = {
  productId: number;
  locationId: number;
  currentPrice: string;
  offerPrice: string;
};

/**
 * The branch prices to add to the history: only what differs from the offer's
 * price, when that is news, and the return to it. Most chains charge the same
 * everywhere, and the offer's own history already tells that price.
 */
export function branchPricesToRecord(
  values: readonly OfferLocationValue[],
  offerPrices: ReadonlyMap<number, string>,
  last: readonly BranchPriceRecord[]
) {
  const lastByBranch = new Map(
    last.map((row) => [`${row.productId}:${row.locationId}`, row])
  );
  return values.flatMap(({ available: _available, stock: _stock, ...value }) => {
    const offerPrice = offerPrices.get(value.productId);
    // A price the store did not give is unknown, not a change.
    if (value.currentPrice === null || offerPrice === undefined) return [];
    const before = lastByBranch.get(`${value.productId}:${value.locationId}`);
    const isNews = sameNumber(value.currentPrice, offerPrice)
      ? before !== undefined && !sameNumber(before.currentPrice, before.offerPrice)
      : !before ||
        !sameNumber(before.currentPrice, value.currentPrice) ||
        !sameNumber(before.offerPrice, offerPrice);
    return isNews ? [{ ...value, currentPrice: value.currentPrice, offerPrice }] : [];
  });
}

export function purchaseTermsPatch(
  purchaseTerms: PurchaseTerms | null,
  observedAt: Date = new Date()
) {
  if (purchaseTerms === null) {
    return {
      purchaseMode: null,
      purchaseUnit: null,
      minimumPurchaseQuantity: null,
      purchaseQuantityIncrement: null,
      maximumPurchaseQuantity: null,
      priceReferenceQuantity: null,
      purchaseTermsSource: null,
      purchaseTermsEvidence: null,
      purchaseTermsObservedAt: observedAt,
    };
  }

  return {
    purchaseMode: purchaseTerms.mode,
    purchaseUnit: purchaseTerms.unit,
    minimumPurchaseQuantity: purchaseTerms.minimum,
    purchaseQuantityIncrement: purchaseTerms.increment,
    maximumPurchaseQuantity: purchaseTerms.maximum,
    priceReferenceQuantity: purchaseTerms.priceReferenceQuantity,
    purchaseTermsSource: purchaseTerms.source,
    purchaseTermsEvidence: purchaseTerms.evidence,
    purchaseTermsObservedAt: observedAt,
  };
}

export function purchaseTermsChanged(
  row: ShopPriceRow,
  purchaseTerms: PurchaseTerms | null | undefined
) {
  if (purchaseTerms === undefined) {
    return false;
  }

  const expected = purchaseTermsPatch(purchaseTerms);
  return (
    (row.purchaseMode ?? null) !== expected.purchaseMode ||
    (row.purchaseUnit ?? null) !== expected.purchaseUnit ||
    Number(row.minimumPurchaseQuantity ?? 0) !==
      Number(expected.minimumPurchaseQuantity ?? 0) ||
    Number(row.purchaseQuantityIncrement ?? 0) !==
      Number(expected.purchaseQuantityIncrement ?? 0) ||
    Number(row.maximumPurchaseQuantity ?? 0) !==
      Number(expected.maximumPurchaseQuantity ?? 0) ||
    Number(row.priceReferenceQuantity ?? 0) !==
      Number(expected.priceReferenceQuantity ?? 0) ||
    (row.purchaseTermsSource ?? null) !== expected.purchaseTermsSource
  );
}

/**
 * Stricter check used only for batch-touch eligibility: a row can skip writing
 * full purchaseTermsPatch (and only refresh purchaseTermsObservedAt) only when
 * nullable numeric fields match exactly (no 0 vs null normalization needed)
 * and purchaseTermsEvidence was loaded and matches structurally.
 */
export function purchaseTermsExactForBatchTouch(
  row: ShopPriceRow,
  purchaseTerms: PurchaseTerms | null | undefined
) {
  if (purchaseTerms === undefined) {
    return true;
  }

  if (row.purchaseTermsEvidence === undefined) {
    return false;
  }

  const expected = purchaseTermsPatch(purchaseTerms);
  return (
    (row.purchaseMode ?? null) === expected.purchaseMode &&
    (row.purchaseUnit ?? null) === expected.purchaseUnit &&
    sameNullableNumber(
      row.minimumPurchaseQuantity,
      expected.minimumPurchaseQuantity
    ) &&
    sameNullableNumber(
      row.purchaseQuantityIncrement,
      expected.purchaseQuantityIncrement
    ) &&
    sameNullableNumber(
      row.maximumPurchaseQuantity,
      expected.maximumPurchaseQuantity
    ) &&
    sameNullableNumber(
      row.priceReferenceQuantity,
      expected.priceReferenceQuantity
    ) &&
    (row.purchaseTermsSource ?? null) === expected.purchaseTermsSource &&
    stableJsonStringify(row.purchaseTermsEvidence) ===
      stableJsonStringify(expected.purchaseTermsEvidence)
  );
}

export function normalizeUrlForComparison(url: string) {
  return url.trim().replace(/\/+$/, "");
}

export function isPriceRowUnchanged(
  row: ShopPriceRow,
  result: ScrapePriceSuccess
) {
  const canonicalUrl = result.canonicalUrl?.trim() || null;
  const urlChanged =
    canonicalUrl !== null &&
    normalizeUrlForComparison(row.url) !==
      normalizeUrlForComparison(canonicalUrl);
  const termsChanged = purchaseTermsChanged(row, result.purchaseTerms);
  const priceAndLocationUnchanged =
    row.currentPrice !== null &&
    productPriceStatesEqual(
      { price: row.currentPrice, regularPrice: row.regularPrice },
      { price: result.currentPrice, regularPrice: result.regularPrice }
    ) &&
    (row.locationId ?? null) === (result.locationId ?? null);

  return priceAndLocationUnchanged && !urlChanged && !termsChanged;
}

export type ScrapeWriteClassification =
  | {
      kind: "batch_touch";
      hasPurchaseTerms: boolean;
      expectedOutOfStockOnline: boolean | null | undefined;
    }
  | {
      kind: "batch_locations";
      canBatchTouchAfterStock: boolean;
      hasPurchaseTerms: boolean;
    }
  | { kind: "individual" };

/**
 * Decides whether a scrape result can share a batched DB write or needs the
 * full per-row applyScrapeResult flow.
 */
export function classifyScrapeWrite(
  row: ShopPriceRow,
  result: ScrapePriceResult
): ScrapeWriteClassification {
  if (result.status !== "ok" || result.productMeasurementUpdate) {
    return { kind: "individual" };
  }

  const unchangedPriceRow = isPriceRowUnchanged(row, result);
  const exactTermsForTouch = purchaseTermsExactForBatchTouch(
    row,
    result.purchaseTerms
  );
  const hasPurchaseTerms = result.purchaseTerms !== undefined;

  if (result.locations !== undefined) {
    return {
      kind: "batch_locations",
      canBatchTouchAfterStock:
        !row.hidden && unchangedPriceRow && exactTermsForTouch,
      hasPurchaseTerms,
    };
  }

  if (row.hidden || !unchangedPriceRow || !exactTermsForTouch) {
    return { kind: "individual" };
  }

  // Only batch-touch when outOfStockOnline is either omitted by the store or
  // already matches what we loaded (and the batch UPDATE double-checks it in SQL).
  if (
    result.outOfStockOnline !== undefined &&
    (row.outOfStockOnline === undefined ||
      row.outOfStockOnline !== result.outOfStockOnline)
  ) {
    return { kind: "individual" };
  }

  return {
    kind: "batch_touch",
    hasPurchaseTerms,
    expectedOutOfStockOnline: result.outOfStockOnline,
  };
}

/**
 * Separates entries whose (shopId, productId) appears more than once so a
 * batch upsert/update never hits the same offer twice in one statement.
 */
export function partitionUniqueBatchEntries<T extends ScrapeWriteEntry>(
  entries: readonly T[]
): { unique: T[]; duplicates: T[] } {
  const counts = new Map<string, number>();
  for (const [row] of entries) {
    const key = `${row.shopId}:${row.productId}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const unique: T[] = [];
  const duplicates: T[] = [];
  for (const entry of entries) {
    const key = `${entry[0].shopId}:${entry[0].productId}`;
    if ((counts.get(key) ?? 0) > 1) {
      duplicates.push(entry);
    } else {
      unique.push(entry);
    }
  }

  return { unique, duplicates };
}

export type StockBatchOutcome = {
  changedProductIds: Set<number>;
  failedProductIds: Set<number>;
};

export type BatchWriteDependencies = {
  batchTouch: (
    shopId: number,
    shopName: string,
    hasPurchaseTerms: boolean,
    expectedOutOfStockOnline: boolean | null | undefined,
    entries: readonly ScrapeWriteEntry[]
  ) => Promise<ScrapeWriteEntry[]>;
  applyStockBatch: (
    shopId: number,
    items: ReadonlyArray<{
      row: ShopPriceRow;
      result: ScrapePriceSuccess;
    }>
  ) => Promise<StockBatchOutcome>;
  applyIndividual: (
    row: ShopPriceRow,
    result: ScrapePriceResult,
    options?: ApplyScrapeResultOptions
  ) => Promise<void>;
  revalidateProduct: (productId: number) => Promise<void>;
};

/**
 * Orchestrates batched writes across unchanged rows, multi-branch stock rows,
 * and individual fallbacks. High-value individual writes (price/URL/terms
 * changes, unhides, errors) run first so a transient batch-touch issue cannot
 * delay or drop them.
 */
export async function executeScrapeResultsBatch(
  entries: readonly ScrapeWriteEntry[],
  deps: BatchWriteDependencies,
  options: { concurrency?: number } = {}
) {
  if (entries.length === 0) {
    return;
  }

  const concurrency = Math.max(1, options.concurrency ?? 2);
  const { unique, duplicates } = partitionUniqueBatchEntries(entries);

  type TouchBucket = {
    shopId: number;
    shopName: string;
    hasPurchaseTerms: boolean;
    expectedOutOfStockOnline: boolean | null | undefined;
    entries: ScrapeWriteEntry[];
  };

  type LocationBatchItem = {
    entry: readonly [ShopPriceRow, ScrapePriceSuccess];
    canBatchTouchAfterStock: boolean;
    hasPurchaseTerms: boolean;
  };

  const touchBuckets = new Map<string, TouchBucket>();
  const locationsByShop = new Map<number, LocationBatchItem[]>();
  const initialIndividual: ScrapeWriteEntry[] = [];

  for (const entry of unique) {
    const [row, result] = entry;
    const plan = classifyScrapeWrite(row, result);

    if (plan.kind === "batch_touch") {
      const oosKey =
        plan.expectedOutOfStockOnline === undefined
          ? "none"
          : String(plan.expectedOutOfStockOnline);
      const key = `${row.shopId}:${plan.hasPurchaseTerms ? 1 : 0}:${oosKey}`;
      let bucket = touchBuckets.get(key);
      if (!bucket) {
        bucket = {
          shopId: row.shopId,
          shopName: result.shopName,
          hasPurchaseTerms: plan.hasPurchaseTerms,
          expectedOutOfStockOnline: plan.expectedOutOfStockOnline,
          entries: [],
        };
        touchBuckets.set(key, bucket);
      }
      bucket.entries.push(entry);
      continue;
    }

    if (plan.kind === "batch_locations" && result.status === "ok") {
      const list = locationsByShop.get(row.shopId);
      const item: LocationBatchItem = {
        entry: [row, result],
        canBatchTouchAfterStock: plan.canBatchTouchAfterStock,
        hasPurchaseTerms: plan.hasPurchaseTerms,
      };
      if (list) {
        list.push(item);
      } else {
        locationsByShop.set(row.shopId, [item]);
      }
      continue;
    }

    initialIndividual.push(entry);
  }

  // 1. Persist price/URL/terms/visibility/stock changes and hides first.
  if (initialIndividual.length > 0) {
    await mapWithConcurrency(
      initialIndividual,
      concurrency,
      ([row, result]) => deps.applyIndividual(row, result)
    );
  }

  // 2. Batch-touch unchanged non-branch rows; any row whose DB state drifted
  //    mid-run or whose chunk errored falls back below.
  const fallbackIndividual: ScrapeWriteEntry[] = [];
  for (const bucket of touchBuckets.values()) {
    const unmatched = await deps.batchTouch(
      bucket.shopId,
      bucket.shopName,
      bucket.hasPurchaseTerms,
      bucket.expectedOutOfStockOnline,
      bucket.entries
    );
    fallbackIndividual.push(...unmatched);
  }

  // 3. Batch branch-stock rows per shop (e.g. Merca Jumbo). Only failed chunks
  //    fall back to full applyIndividual; committed chunks keep their
  //    changedProductIds for revalidation.
  const postStockIndividual: Array<{
    entry: readonly [ShopPriceRow, ScrapePriceSuccess];
    stockChanged: boolean;
  }> = [];
  const productIdsToRevalidate: number[] = [];

  for (const [shopId, items] of locationsByShop) {
    const stockOutcome = await deps.applyStockBatch(
      shopId,
      items.map(({ entry: [row, result] }) => ({ row, result }))
    );

    const touchByTerms = new Map<boolean, ScrapeWriteEntry[]>();
    for (const item of items) {
      const productId = item.entry[0].productId;
      if (stockOutcome.failedProductIds.has(productId)) {
        fallbackIndividual.push(item.entry);
        continue;
      }

      if (item.canBatchTouchAfterStock) {
        const list = touchByTerms.get(item.hasPurchaseTerms);
        if (list) {
          list.push(item.entry);
        } else {
          touchByTerms.set(item.hasPurchaseTerms, [item.entry]);
        }
      } else {
        postStockIndividual.push({
          entry: item.entry,
          stockChanged: stockOutcome.changedProductIds.has(productId),
        });
      }
    }

    const shopName = items[0].entry[1].shopName;
    for (const [hasPurchaseTerms, touchEntries] of touchByTerms) {
      const unmatched = await deps.batchTouch(
        shopId,
        shopName,
        hasPurchaseTerms,
        undefined,
        touchEntries
      );
      const unmatchedIds = new Set(unmatched.map(([row]) => row.productId));
      for (const [row, result] of touchEntries) {
        const stockChanged = stockOutcome.changedProductIds.has(row.productId);
        if (unmatchedIds.has(row.productId)) {
          postStockIndividual.push({
            entry: [row, result as ScrapePriceSuccess],
            stockChanged,
          });
        } else if (stockChanged) {
          productIdsToRevalidate.push(row.productId);
        }
      }
    }
  }

  if (productIdsToRevalidate.length > 0) {
    await mapWithConcurrency(
      productIdsToRevalidate,
      concurrency,
      (productId) => deps.revalidateProduct(productId)
    );
  }

  if (postStockIndividual.length > 0) {
    await mapWithConcurrency(
      postStockIndividual,
      concurrency,
      ({ entry: [row, result], stockChanged }) =>
        deps.applyIndividual(row, result, {
          skipStockSignals: true,
          stockChanged,
        })
    );
  }

  if (fallbackIndividual.length > 0) {
    await mapWithConcurrency(
      fallbackIndividual,
      concurrency,
      ([row, result]) => deps.applyIndividual(row, result)
    );
  }

  // Duplicate keys (should not happen in normal runs) run sequentially so
  // ordering is preserved without intra-statement conflicts.
  for (const [row, result] of duplicates) {
    await deps.applyIndividual(row, result);
  }
}
