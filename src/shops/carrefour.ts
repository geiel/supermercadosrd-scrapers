import { z } from "zod";
import { fetchWithRetry, getCarrefourHeaders } from "../http-client.js";
import { error, notFound, ok, withStock } from "../result.js";
import {
  buildPurchaseTerms,
  normalizePurchaseUnit,
} from "../purchase-terms.js";
import { parseProductUnit } from "../unit-utils.js";
import type {
  FetchWithRetryConfig,
  ScrapeLocationAvailability,
  ScrapePriceInput,
  ScrapePriceResult,
} from "../types.js";

const shopId = 10;
const CARREFOUR_TYPESENSE_BASE_URL = "https://typesense.quickkart.app";
const CARREFOUR_DEFAULT_PLAZA_DUARTE_COLLECTION_ID =
  process.env.CARREFOUR_PLAZA_DUARTE_COLLECTION_ID?.trim() ?? "";
const CARREFOUR_PLAZA_DUARTE_LOCATION_ID = "plaza_duarte";

/**
 * The other stores' collections, «market=<id>,city_correa=<id>», by their code
 * in shop_locations. Each store has its own catalog and prices (~80 % of the
 * shared products differ, 2026-12-24). Without this setting only Plaza Duarte
 * is read and no branch is stored.
 */
export function parseCarrefourBranchCollections(value: string | undefined) {
  return (value ?? "").split(",").flatMap((entry) => {
    const [externalId, collection] = entry.split("=").map((part) => part.trim());
    return externalId && collection ? [{ externalId, collection }] : [];
  });
}

const carrefourProductSchema = z
  .object({
    internalCode: z.union([z.string(), z.number()]),
    salePrice: z.unknown().optional(),
    offerPrice: z.unknown().optional(),
    minPurchase: z.unknown().optional(),
    maxPurchase: z.unknown().optional(),
    itemName: z.string().nullable().optional(),
  })
  .passthrough();

const carrefourSearchResponseSchema = z
  .object({
    hits: z
      .array(
        z.object({
          document: carrefourProductSchema.nullable().optional(),
        })
      )
      .optional()
      .default([]),
  })
  .passthrough();

type CarrefourProduct = z.infer<typeof carrefourProductSchema>;

export function extractCarrefourPurchaseTerms(
  product: Pick<CarrefourProduct, "minPurchase" | "maxPurchase" | "itemName">,
  input: Pick<ScrapePriceInput, "presentation" | "purchaseMode" | "purchaseUnit">
) {
  const parsedProductUnit = parseProductUnit(input);
  const normalizedMeasureUnit = normalizePurchaseUnit(input.purchaseUnit ?? parsedProductUnit?.normalizedUnit, "");
  const isMeasuredProduct = input.purchaseMode === "measure" && normalizedMeasureUnit && normalizedMeasureUnit !== "UND";
  const sourceHasPackageSize = /\d+(?:[.,]\d+)?\s*(?:G|GR|KG|LB|OZ|ML|LT|L|UN|UND)\b/i.test(product.itemName ?? "");
  const isWholePackage = input.purchaseMode === "unit" || parsedProductUnit?.measurement === "count" || sourceHasPackageSize;
  if (!isMeasuredProduct && !isWholePackage) return undefined;

  return buildPurchaseTerms({
    mode: isMeasuredProduct ? "measure" : "unit",
    unit: isMeasuredProduct ? normalizedMeasureUnit : "UND",
    minimum: product.minPurchase,
    increment: 1,
    maximum: product.maxPurchase,
    priceReferenceQuantity: 1,
    source: "carrefour_typesense",
    evidence: {
      minPurchase: product.minPurchase,
      maxPurchase: product.maxPurchase,
      itemName: product.itemName,
      productUnit: input.presentation,

      inference: isMeasuredProduct
        ? "existing_measured_offer"
        : "whole_package_or_count",
    },
  });
}

function normalizeString(value: unknown) {
  return String(value ?? "").trim();
}

function normalizePrice(value: unknown) {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : NaN;

  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }

  return String(parsed);
}

function getPositivePrice(value: unknown) {
  const price = normalizePrice(value);
  return price && Number(price) > 0 ? price : null;
}

function buildCarrefourCanonicalUrl(sku: string) {
  return `https://www.carrefour.do/?s=${encodeURIComponent(sku)}`;
}

function getSkuFromUrl(url: string) {
  try {
    const parsed = new URL(url);
    const searchSku = parsed.searchParams.get("s")?.trim();

    if (searchSku) {
      return searchSku;
    }

    return parsed.pathname.match(/\/([0-9]{4,})\/?$/)?.[1] ?? null;
  } catch {
    return url.match(/[?&]s=([^&#]+)/)?.[1] ?? null;
  }
}

function getCarrefourSku(input: ScrapePriceInput) {
  return input.api?.trim() || getSkuFromUrl(input.url);
}

function getCollectionId(input: ScrapePriceInput) {
  const locationId = input.locationId?.trim();

  if (!locationId || locationId === CARREFOUR_PLAZA_DUARTE_LOCATION_ID) {
    return CARREFOUR_DEFAULT_PLAZA_DUARTE_COLLECTION_ID;
  }

  return locationId;
}

async function fetchCarrefourProductBySku(
  input: {
    sku: string;
    collectionId: string;
  },
  requestConfig?: FetchWithRetryConfig
) {
  const params = new URLSearchParams({
    q: "*",
    query_by: "itemName",
    filter_by: `internalCode:=${input.sku}`,
    limit: "1",
    highlight_fields: "none",
  });
  const response = await fetchWithRetry(
    `${CARREFOUR_TYPESENSE_BASE_URL}/collections/${input.collectionId}/documents/search?${params.toString()}`,
    {
      headers: getCarrefourHeaders(),
    },
    requestConfig
  );

  if (!response) {
    return undefined;
  }

  if (!response.ok) {
    return undefined;
  }

  const jsonResponse: unknown = await response.json().catch(() => null);
  if (!jsonResponse) {
    return undefined;
  }

  const parsed = carrefourSearchResponseSchema.safeParse(jsonResponse);
  if (!parsed.success) {
    return undefined;
  }

  return parsed.data.hits[0]?.document ?? null;
}

const carrefourMultiSearchSchema = z.object({ results: z.array(z.unknown()) });
// A store that failed answers {code, error}, without hits.
const carrefourStoreAnswerSchema = z.object({
  hits: z.array(z.object({ document: carrefourProductSchema })),
});

/**
 * The product at every store, in one request. null = the store does not list
 * it, undefined = no usable answer for that store.
 */
async function fetchCarrefourProductAtStores(
  sku: string,
  collections: string[],
  requestConfig?: FetchWithRetryConfig
): Promise<Array<CarrefourProduct | null | undefined>> {
  const response = await fetchWithRetry(
    `${CARREFOUR_TYPESENSE_BASE_URL}/multi_search`,
    {
      method: "POST",
      headers: { ...getCarrefourHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({
        searches: collections.map((collection) => ({
          collection,
          q: "*",
          query_by: "itemName",
          filter_by: `internalCode:=${sku}`,
          per_page: 1,
          highlight_fields: "none",
        })),
      }),
    },
    requestConfig
  );
  const parsed = carrefourMultiSearchSchema.safeParse(
    response?.ok ? await response.json().catch(() => null) : null
  );

  return collections.map((_, index) => {
    const answer = carrefourStoreAnswerSchema.safeParse(
      parsed.success ? parsed.data.results[index] : null
    );
    return answer.success ? (answer.data.hits[0]?.document ?? null) : undefined;
  });
}

function getCurrentPrice(product: CarrefourProduct) {
  const salePrice = normalizePrice(product.salePrice);
  const offerPrice = getPositivePrice(product.offerPrice);

  return offerPrice ?? salePrice;
}

function getRegularPrice(product: CarrefourProduct, currentPrice: string) {
  const salePrice = normalizePrice(product.salePrice);

  if (salePrice && Number(salePrice) !== Number(currentPrice)) {
    return salePrice;
  }

  return null;
}

function isAvailable(product: CarrefourProduct) {
  const salePrice = normalizePrice(product.salePrice);
  const maxPurchase = Number(product.maxPurchase);

  return Boolean(
    salePrice &&
      Number(salePrice) > 0 &&
      Number.isFinite(maxPurchase) &&
      maxPurchase > 0
  );
}

function toBranchAvailability(
  externalId: string,
  product: CarrefourProduct | null
): ScrapeLocationAvailability {
  const currentPrice = product && isAvailable(product) ? getCurrentPrice(product) : null;
  return {
    externalId,
    available: currentPrice !== null,
    stock: null,
    currentPrice,
    regularPrice: product && currentPrice ? getRegularPrice(product, currentPrice) : null,
  };
}

export async function scrapeCarrefourPrice(
  input: ScrapePriceInput,
  requestConfig?: FetchWithRetryConfig
): Promise<ScrapePriceResult> {
  const sku = getCarrefourSku(input);

  if (!sku) {
    return error(shopId, "missing_sku", false, false);
  }

  const collectionId = getCollectionId(input);
  if (!collectionId) {
    return error(shopId, "missing_collection_id", false, false);
  }

  const branches =
    collectionId === CARREFOUR_DEFAULT_PLAZA_DUARTE_COLLECTION_ID
      ? parseCarrefourBranchCollections(process.env.CARREFOUR_BRANCH_COLLECTION_IDS)
      : [];
  let product: CarrefourProduct | null | undefined;
  let locations: ScrapeLocationAvailability[] | undefined;
  if (branches.length > 0) {
    const stores = [
      { externalId: CARREFOUR_PLAZA_DUARTE_LOCATION_ID, collection: collectionId },
      ...branches,
    ];
    const found = await fetchCarrefourProductAtStores(
      sku,
      stores.map((store) => store.collection),
      requestConfig
    );
    product = found[0];
    // A store without an answer is unknown: the stored branches stay.
    const answered = found.flatMap((item, index) =>
      item === undefined ? [] : [toBranchAvailability(stores[index].externalId, item)]
    );
    locations = answered.length === stores.length ? answered : undefined;
  } else {
    product = await fetchCarrefourProductBySku({ sku, collectionId }, requestConfig);
  }

  if (product === undefined) {
    return error(shopId, "request_failed", true, false);
  }

  if (product === null) {
    return notFound(shopId, "product_not_found", true);
  }

  if (!isAvailable(product)) {
    return notFound(shopId, "product_unavailable", true);
  }

  const currentPrice = getCurrentPrice(product);
  if (!currentPrice) {
    return error(shopId, "price_not_found", false, true);
  }

  const canonicalSku = normalizeString(product.internalCode) || sku;
  const purchaseTerms = extractCarrefourPurchaseTerms(product, input);

  return withStock(
    ok(
      shopId,
      currentPrice,
      getRegularPrice(product, currentPrice),
      collectionId === CARREFOUR_DEFAULT_PLAZA_DUARTE_COLLECTION_ID
        ? CARREFOUR_PLAZA_DUARTE_LOCATION_ID
        : collectionId,
      buildCarrefourCanonicalUrl(canonicalSku),
      undefined,
      purchaseTerms
    ),
    { locations }
  );
}
