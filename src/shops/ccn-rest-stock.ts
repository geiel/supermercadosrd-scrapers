import { magentoEnd, withPromotion } from "../promotion.js";
import { z } from "zod";
import { fetchWithRetryDetailed, getNacionalHeaders } from "../http-client.js";
import { error, notFound, ok, withStock } from "../result.js";
import type { FetchWithRetryConfig, ScrapePriceResult } from "../types.js";
import { resolveJumboStoreCode } from "./jumbo-shared.js";
import { MAGENTO_EMPTY_ITEMS_REASON } from "./magento-graphql-batch.js";
import { resolveMercaJumboStoreCode } from "./merca-jumbo-shared.js";
import { isSpecialPriceActive, parsePrice } from "./nacional.js";

// Nacional, Jumbo and Merca Jumbo (the same Magento) leave a product with no
// stock out of GraphQL, while their web page still shows it with its price
// and «Notificarme cuando este producto vuelva a stock» (is_salable empty,
// schema.org OutOfStock). Checked 2026-11-26: 30 of 30 Nacional offers left
// out of GraphQL were out of stock on the web and the 17 listed ones in stock;
// Jumbo's left-out offers were either out of stock on the web or 404.
//
// The REST catalog tells them apart in one request for many SKUs: a product
// still enabled (status 1) on the store's website is out of stock online,
// with the price the web shows; one disabled (status 2) or off the website
// is gone.
export const CCN_STOCK_STORES = {
  2: { websiteId: 1, storeCode: () => "default" },
  3: { websiteId: 51, storeCode: resolveJumboStoreCode },
  7: { websiteId: 59, storeCode: () => resolveMercaJumboStoreCode() ?? "mercajumbo" },
} as const;

export type CcnStockShopId = keyof typeof CCN_STOCK_STORES;

export function isCcnStockShop(shopId: number): shopId is CcnStockShopId {
  return shopId in CCN_STOCK_STORES;
}

const restItemSchema = z.object({
  sku: z.string(),
  status: z.union([z.number(), z.string()]).nullish(),
  price: z.union([z.number(), z.string()]).nullish(),
  extension_attributes: z
    .object({ website_ids: z.array(z.union([z.number(), z.string()])).nullish() })
    .nullish(),
  custom_attributes: z
    .array(z.object({ attribute_code: z.string(), value: z.unknown() }))
    .nullish(),
});

export type CcnRestItem = z.infer<typeof restItemSchema>;

const restResponseSchema = z.object({
  items: z.array(z.unknown()).nullish(),
  total_count: z.number().nullish(),
});

// null marks a SKU REST listed but whose item could not be read.
export type CcnRestListing =
  | { ok: true; items: Map<string, CcnRestItem | null> }
  | { ok: false; reason: string };

export async function fetchCcnRestProductsBySkus(
  shopId: CcnStockShopId,
  skus: string[],
  requestConfig?: FetchWithRetryConfig
): Promise<CcnRestListing> {
  const params = new URLSearchParams({
    "searchCriteria[filter_groups][0][filters][0][field]": "sku",
    "searchCriteria[filter_groups][0][filters][0][value]": skus.join(","),
    "searchCriteria[filter_groups][0][filters][0][condition_type]": "in",
    // Room for SKUs the store has twice (see readCcnRestListing): with a page
    // of exactly skus.length, one repeated SKU pushes another off the page.
    "searchCriteria[pageSize]": String(skus.length * 2),
    fields:
      "items[sku,status,price,extension_attributes[website_ids],custom_attributes[attribute_code,value]],total_count",
  });
  const url = `https://supermercadosnacional.com/rest/${CCN_STOCK_STORES[shopId].storeCode()}/V1/products?${params}`;
  const { response, failureReason } = await fetchWithRetryDetailed(
    url,
    {
      headers: {
        Accept: "application/json",
        Referer: "https://supermercadosnacional.com/",
        "User-Agent": getNacionalHeaders()["User-Agent"],
      },
    },
    requestConfig
  );

  if (!response) return { ok: false, reason: failureReason };
  if (!response.ok) return { ok: false, reason: `http_${response.status}` };

  return readCcnRestListing(shopId, await response.json().catch(() => null));
}

/**
 * Reads a REST products answer into one item per SKU. Only an explicit list
 * holding every item it counts can prove an absence: a missing list or a
 * shorter one (a truncated page) proves nothing.
 *
 * The store can hold one SKU twice: since 2026-12-01 Merca Jumbo's 3309947
 * has a second, newer product on no website next to the one on Jumbo and
 * Merca (websites 51 and 59). That SKU is decided alone, never failing the
 * rest of the request: the one copy on this store's website wins when every
 * other copy is clearly off it; when all copies are off it, it is gone;
 * anything else is unreadable (null), so its stored price stays.
 */
export function readCcnRestListing(shopId: CcnStockShopId, payload: unknown): CcnRestListing {
  const parsed = restResponseSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, reason: "invalid_payload" };

  const rawItems = parsed.data.items;
  if (
    !Array.isArray(rawItems) ||
    typeof parsed.data.total_count !== "number" ||
    parsed.data.total_count !== rawItems.length
  ) {
    return { ok: false, reason: "incomplete_listing" };
  }

  // An item without its SKU could be any of the asked ones: nothing proven.
  if (
    rawItems.some((raw) => {
      const sku = (raw as { sku?: unknown } | null)?.sku;
      return typeof sku !== "string" || sku.trim() === "";
    })
  ) {
    return { ok: false, reason: "unidentified_items" };
  }

  const copiesBySku = new Map<string, Array<CcnRestItem | null>>();
  for (const raw of rawItems) {
    const sku = (raw as { sku: string }).sku;
    const item = restItemSchema.safeParse(raw);
    const copies = copiesBySku.get(sku) ?? [];
    copies.push(item.success ? item.data : null);
    copiesBySku.set(sku, copies);
  }

  const websiteId = CCN_STOCK_STORES[shopId].websiteId;
  const placement = (item: CcnRestItem | null) => {
    const websiteIds = item?.extension_attributes?.website_ids;
    if (!item || !Array.isArray(websiteIds)) return "unknown";
    if (websiteIds.some((id) => Number(id) === websiteId)) return "on";
    return "off";
  };

  const items = new Map<string, CcnRestItem | null>();
  for (const [sku, copies] of copiesBySku) {
    if (copies.length === 1) {
      items.set(sku, copies[0]);
      continue;
    }
    const placements = copies.map(placement);
    const on = copies.filter((_, index) => placements[index] === "on");
    if (placements.includes("unknown") || on.length > 1) {
      items.set(sku, null);
    } else {
      // All off this store: gone whatever their order, so prefer a copy that
      // says its status (one without it would read as unknown).
      items.set(sku, on[0] ?? copies.find((copy) => copy?.status != null) ?? copies[0]);
    }
  }
  return { ok: true, items };
}

function attribute(item: CcnRestItem, code: string) {
  return item.custom_attributes?.find((entry) => entry.attribute_code === code)?.value;
}

/**
 * A product GraphQL left out: out of stock online when the store still sells
 * it on its website (with the price its page shows), gone otherwise.
 */
export function toCcnLeftOutResult(
  shopId: CcnStockShopId,
  item: CcnRestItem,
  now = new Date()
): ScrapePriceResult {
  // Disabled (2) or off this store's website: gone. Anything REST leaves
  // unsaid (no status, no websites, no price) proves nothing: the stored
  // price stays and nothing is hidden.
  const status = Number(item.status);
  const websiteIds = item.extension_attributes?.website_ids;
  if (status === 2) {
    return notFound(shopId, "product_not_found", true);
  }
  if (status !== 1 || !Array.isArray(websiteIds)) {
    return error(shopId, "stock_unknown", false, false);
  }
  if (!websiteIds.some((websiteId) => Number(websiteId) === CCN_STOCK_STORES[shopId].websiteId)) {
    return notFound(shopId, "product_not_found", true);
  }

  const regularPrice = parsePrice(item.price);
  if (regularPrice === null || regularPrice <= 0) {
    return error(shopId, "price_not_found", false, false);
  }

  const specialPrice = parsePrice(attribute(item, "special_price"));
  const onSale =
    specialPrice !== null &&
    specialPrice > 0 &&
    specialPrice < regularPrice &&
    isSpecialPriceActive(attribute(item, "special_from_date"), attribute(item, "special_to_date"), now);

  return withStock(
    onSale
      ? withPromotion(
          ok(shopId, specialPrice.toString(), regularPrice.toString()),
          magentoEnd({ special_price: specialPrice, special_to_date: attribute(item, "special_to_date") }, String(specialPrice))
        )
      : ok(shopId, regularPrice.toString(), null),
    // Merca Jumbo lists its branches: none has it, so the old rows go.
    { outOfStockOnline: true, ...(shopId === 7 ? { locations: [] } : {}) }
  );
}

/**
 * A product in a batch GraphQL counted but listed nothing of. The empty list
 * does not say it is out of stock, so REST only decides whether it is gone; a
 * product still sold keeps its stored price and stock until a later run gets
 * a complete list. On 2026-12-25 Jumbo answered this way for 149 products
 * that had just run out of stock, and the single lookup, which asks the same
 * GraphQL, hid them all.
 */
export function toCcnEmptyListingResult(shopId: CcnStockShopId, item: CcnRestItem): ScrapePriceResult {
  const result = toCcnLeftOutResult(shopId, item);
  return result.status === "ok" ? error(shopId, MAGENTO_EMPTY_ITEMS_REASON, true, false) : result;
}
