import { timestampEnd, withPromotion } from "../promotion.js";
import { z } from "zod";
import { fetchInstaleapProducts } from "./instaleap-products.js";
import { GARRIDO_STORE_REFERENCES } from "../garrido-locations.js";
import { getGarridoHeaders } from "../http-client.js";
import { error, notFound, ok } from "../result.js";
import {
  buildPurchaseTerms,
  inferModeFromUnit,
  normalizePurchaseUnit,
  type PurchaseTerms,
} from "../purchase-terms.js";
import { parseProductUnit } from "../unit-utils.js";
import type {
  FetchWithRetryConfig,
  ScrapeLocationAvailability,
  ScrapePriceInput,
  ScrapePriceResult,
} from "../types.js";

const shopId = 8;
const GARRIDO_URL_SKU_PATTERN = /\/p\/([^/?#]+)/i;

const query = `query GetProductsBySKU($getProductsBySKUInput: GetProductsBySKUInput!) {
  getProductsBySKU(getProductsBySKUInput: $getProductsBySKUInput) {
    sku
    price
    unit
    subUnit
    subQty
    minQty
    maxQty
    clickMultiplier
    isActive
    isAvailable
    promotion {
      endDateTime
      isActive
      conditions {
        price
      }
    }
  }
}`;

const productSchema = z.object({
  sku: z.string(),
  price: z.number().nullable().optional(),
  unit: z.string().nullable().optional(),
  subUnit: z.string().nullable().optional(),
  subQty: z.number().nullable().optional(),
  minQty: z.number().nullable().optional(),
  maxQty: z.number().nullable().optional(),
  clickMultiplier: z.number().nullable().optional(),
  isActive: z.boolean().nullable().optional(),
  isAvailable: z.boolean().nullable().optional(),
  promotion: z
    .object({
      isActive: z.boolean().nullable().optional(),
      endDateTime: z.unknown().optional(),
      conditions: z
        .array(
          z.object({
            price: z.number().nullable().optional(),
          })
        )
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

const responseSchema = z.object({
  // An answer with errors is no answer, even if it brings an empty list.
  errors: z.array(z.unknown()).max(0).nullish(),
  data: z.object({
    getProductsBySKU: z.array(productSchema),
  }),
});

type GarridoProduct = z.infer<typeof productSchema>;
type GarridoPurchaseFields = Pick<
  GarridoProduct,
  | "unit"
  | "subUnit"
  | "subQty"
  | "minQty"
  | "maxQty"
  | "clickMultiplier"
>;

function firstNonEmptyString(...values: Array<string | null | undefined>) {
  return values.find((value) => value?.trim())?.trim() ?? null;
}

export function resolveGarridoPurchaseUnit(input: {
  subUnit?: string | null;
  unit?: string | null;
  productUnit?: string | null;

}) {
  const sourceUnit = normalizePurchaseUnit(
    firstNonEmptyString(input.subUnit, input.unit),
    ""
  );
  if (!sourceUnit || sourceUnit === "UND") {
    return "UND";
  }

  const parsedProductUnit = parseProductUnit({
    presentation: input.productUnit,

  });
  if (
    parsedProductUnit &&
    (parsedProductUnit.measurement === "count" ||
      parsedProductUnit.normalizedUnit !== sourceUnit ||
      parsedProductUnit.amount !== 1)
  ) {
    return "UND";
  }

  return sourceUnit;
}

function extractGarridoSkuFromUrl(url: string) {
  try {
    const pathname = new URL(url).pathname;
    return pathname.match(GARRIDO_URL_SKU_PATTERN)?.[1] ?? null;
  } catch {
    return url.match(GARRIDO_URL_SKU_PATTERN)?.[1] ?? null;
  }
}

function getGarridoSkuCandidates(input: ScrapePriceInput) {
  const skuCandidates: string[] = [];

  if (input.api?.trim()) {
    skuCandidates.push(input.api.trim());
  }

  const urlSku = extractGarridoSkuFromUrl(input.url);
  if (urlSku && !skuCandidates.includes(urlSku)) {
    skuCandidates.push(urlSku);
  }

  return skuCandidates;
}

/**
 * The product at every branch, in the order of GARRIDO_STORE_REFERENCES: one
 * request with one operation per branch. null = the branch does not have it,
 * undefined = no usable answer for that branch.
 */
async function fetchGarridoBranches(
  sku: string,
  requestConfig?: FetchWithRetryConfig
): Promise<Array<GarridoProduct | null | undefined>> {
  const jsonResponse = await fetchInstaleapProducts(
    GARRIDO_STORE_REFERENCES.map((storeReference) => ({
      operationName: "GetProductsBySKU",
      variables: {
        getProductsBySKUInput: {
          clientId: "TIENDAS_GARRIDO",
          skus: [sku],
          storeReference,
        },
      },
      query,
    })),
    getGarridoHeaders(),
    requestConfig
  );
  const answers = Array.isArray(jsonResponse) ? jsonResponse : [];

  return GARRIDO_STORE_REFERENCES.map((_, index) => {
    const parsed = responseSchema.safeParse(answers[index]);
    return parsed.success
      ? (parsed.data.data.getProductsBySKU[0] ?? null)
      : undefined;
  });
}

function getActivePrice(product: GarridoProduct) {
  const promotionPrice =
    product.promotion?.isActive !== false
      ? product.promotion?.conditions?.[0]?.price
      : undefined;

  return typeof promotionPrice === "number" ? promotionPrice : product.price;
}

function getPriceMultiplier(product: Pick<GarridoProduct, "clickMultiplier">) {
  const clickMultiplier = product.clickMultiplier;

  if (
    typeof clickMultiplier !== "number" ||
    !Number.isFinite(clickMultiplier) ||
    clickMultiplier <= 1
  ) {
    return 1;
  }

  return clickMultiplier;
}

function getPurchaseIncrement(product: GarridoPurchaseFields) {
  for (const value of [product.clickMultiplier, product.subQty]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  }

  return 1;
}

function isWholePositive(value: number) {
  return Number.isFinite(value) && value > 0 && Number.isInteger(value);
}

export function extractGarridoPurchaseTerms(
  product: GarridoPurchaseFields,
  input: Pick<ScrapePriceInput, "presentation">
): PurchaseTerms | null | undefined {
  const hasExactPurchaseFields = [
    product.subQty,
    product.minQty,
    product.maxQty,
    product.clickMultiplier,
  ].some((value) => typeof value === "number" && Number.isFinite(value));
  if (!hasExactPurchaseFields) {
    return undefined;
  }

  const increment = getPurchaseIncrement(product);
  const minimum =
    typeof product.minQty === "number" && product.minQty > 0
      ? product.minQty
      : increment;
  const unit = resolveGarridoPurchaseUnit({
    subUnit: product.subUnit,
    unit: product.unit,
    productUnit: input.presentation,

  });

  if (
    unit === "UND" &&
    (!isWholePositive(minimum) || !isWholePositive(increment))
  ) {
    return null;
  }

  return buildPurchaseTerms({
    mode: inferModeFromUnit(unit),
    unit,
    minimum,
    increment,
    maximum: product.maxQty,
    priceReferenceQuantity: getPriceMultiplier(product),
    source: "garrido_instaleap",
    evidence: {
      unit: product.unit,
      subUnit: product.subUnit,
      subQty: product.subQty,
      minQty: product.minQty,
      maxQty: product.maxQty,
      clickMultiplier: product.clickMultiplier,
      productUnit: input.presentation,

      resolvedUnit: unit,
    },
  });
}

function toGarridoPriceString(price: number, product: GarridoProduct) {
  const displayPrice = price * getPriceMultiplier(product);
  const roundedPrice = Math.round((displayPrice + Number.EPSILON) * 100) / 100;

  return String(roundedPrice);
}

function isGarridoProductAvailable(
  product: GarridoProduct | null | undefined
): product is GarridoProduct {
  return Boolean(
    product && product.isActive !== false && product.isAvailable !== false
  );
}

function getGarridoPrices(product: GarridoProduct) {
  const currentPrice = getActivePrice(product);
  if (typeof currentPrice !== "number" || !Number.isFinite(currentPrice)) {
    return null;
  }

  const prices = {
    currentPrice: toGarridoPriceString(currentPrice, product),
    regularPrice:
      typeof product.price === "number" && product.price !== currentPrice
        ? toGarridoPriceString(product.price, product)
        : null,
  };
  const promotionEndUnknown = product.promotion?.isActive && product.promotion.endDateTime === undefined &&
    Number(prices.currentPrice) < Number(prices.regularPrice);
  return withPromotion({ ...prices, ...(promotionEndUnknown && { promotionEndUnknown: true as const }) }, product.promotion?.isActive === true
    ? timestampEnd("promotion.endDateTime", product.promotion.endDateTime)
    : undefined);
}

/**
 * Units are left out: `stock` read 8 for 282 of 287 answers (2026-12-24), so
 * it is a cap, not a count.
 */
function garridoLocations(
  branches: Array<GarridoProduct | null | undefined>
): ScrapeLocationAvailability[] | undefined {
  // A branch that did not answer is unknown, not out of stock.
  if (branches.some((product) => product === undefined)) {
    return undefined;
  }

  return GARRIDO_STORE_REFERENCES.map((externalId, index) => {
    const product = branches[index];
    const available = isGarridoProductAvailable(product);
    const prices = available ? getGarridoPrices(product) : null;

    return {
      externalId,
      available,
      stock: null,
      currentPrice: prices?.currentPrice ?? null,
      regularPrice: prices?.regularPrice ?? null,
      ...(prices?.promotion && { promotion: prices.promotion }),
      ...(prices?.promotionEndUnknown && { promotionEndUnknown: true as const }),
    };
  });
}

export async function scrapeGarridoPrice(
  input: ScrapePriceInput,
  requestConfig?: FetchWithRetryConfig
): Promise<ScrapePriceResult> {
  const skuCandidates = getGarridoSkuCandidates(input);
  if (skuCandidates.length === 0) {
    return error(shopId, "missing_api", false, false);
  }

  for (const sku of skuCandidates) {
    const branches = await fetchGarridoBranches(sku, requestConfig);

    // The price comes from the first branch that has it.
    for (const [index, storeReference] of GARRIDO_STORE_REFERENCES.entries()) {
      const product = branches[index];

      if (product === undefined) {
        return error(shopId, "request_failed", true, false);
      }

      if (!isGarridoProductAvailable(product)) {
        continue;
      }

      const prices = getGarridoPrices(product);
      if (!prices) {
        return error(shopId, "price_not_found", false, false);
      }

      const locations = garridoLocations(branches);
      const result = ok(
        shopId,
        prices.currentPrice,
        prices.regularPrice,
        storeReference,
        `https://www.garrido.com.do/p/${encodeURIComponent(product.sku || sku)}`,
        undefined,
        extractGarridoPurchaseTerms(product, input)
      );

      return withPromotion({
        ...result,
        ...(locations && { locations }),
        ...(prices.promotionEndUnknown && { promotionEndUnknown: true as const }),
      }, prices.promotion);
    }
  }

  return notFound(shopId, "product_not_found", true);
}
