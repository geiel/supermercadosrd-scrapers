import { magentoEnd, withPromotion } from "../promotion.js";
import { z } from "zod";
import {
  fetchWithRetryDetailed,
  getJumboHeaders,
} from "../http-client.js";
import {
  buildJumboProductUrl,
  buildJumboProductUrlFromNameAndSku,
  extractJumboSkuCandidates,
} from "../recovery/shared.js";
import { error, notFound, ok, withStock } from "../result.js";
import type {
  FetchWithRetryConfig,
  ScrapePriceInput,
  ScrapePriceResult,
} from "../types.js";
import {
  extractJumboImageUrls,
  JUMBO_GRAPHQL_URL,
  jumboImageGraphqlFields,
  resolveJumboStoreCode,
} from "./jumbo-shared.js";
import {
  extractMagentoGraphqlPurchaseTerms,
  magentoPurchaseTermsGraphqlFields,
  magentoPurchaseTermsGraphqlSchema,
} from "./magento-graphql-purchase-terms.js";
import {
  fetchMagentoGraphqlItemsBySku,
  magentoOutOfStockOnline,
  magentoStockStatusSchema,
} from "./magento-graphql-batch.js";

const shopId = 3;

const jumboProductItemFields = `
      sku
      stock_status
      special_price
      special_to_date
      name
      url_key
${jumboImageGraphqlFields}
${magentoPurchaseTermsGraphqlFields}
      price_range {
        minimum_price {
          final_price {
            value
          }
          regular_price {
            value
          }
        }
      }`;

const jumboProductQuery = `query JumboProductBySku($sku: String!) {
  products(filter: { sku: { eq: $sku } }) {
    items {${jumboProductItemFields}
    }
  }
}`;

const jumboProductsBySkuQuery = `query JumboProductsBySku($skus: [String!]!, $pageSize: Int!) {
  products(filter: { sku: { in: $skus } }, pageSize: $pageSize) {
    total_count
    items {${jumboProductItemFields}
    }
  }
}`;

const jumboProductItemSchema = z
  .object({
    sku: z.string(),
    name: z.string().nullable().optional(),
    url_key: z.string().nullable().optional(),
    stock_status: magentoStockStatusSchema,
    special_price: z.unknown().optional(),
    special_to_date: z.unknown().optional(),
    image: z
      .object({
        url: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    small_image: z
      .object({
        url: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    thumbnail: z
      .object({
        url: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    media_gallery: z
      .array(
        z.object({
          url: z.string().nullable().optional(),
          disabled: z.boolean().nullable().optional(),
        })
      )
      .nullable()
      .optional(),
    price_range: z
      .object({
        minimum_price: z.object({
          final_price: z.object({
            value: z.number().nullable().optional(),
          }),
          regular_price: z.object({
            value: z.number().nullable().optional(),
          }),
        }),
      })
      .nullable()
      .optional(),
  })
  .merge(magentoPurchaseTermsGraphqlSchema);

const jumboProductResponseSchema = z.object({
  data: z.object({
    products: z.object({
      items: z.array(jumboProductItemSchema).default([]),
    }),
  }),
});

function toPriceString(value: number | null | undefined) {
  return value === null || value === undefined || Number.isNaN(value)
    ? null
    : String(value);
}

export type JumboProduct = z.infer<typeof jumboProductItemSchema>;

function buildScrapeableJumboProductUrl(product: JumboProduct) {
  const urlFromKey = product.url_key
    ? buildJumboProductUrl(product.url_key)
    : null;
  if (urlFromKey && extractJumboSkuCandidates(urlFromKey).length > 0) {
    return urlFromKey;
  }

  return product.name
    ? buildJumboProductUrlFromNameAndSku(product.name, product.sku)
    : null;
}

export async function scrapeJumboPrice(
  input: ScrapePriceInput,
  requestConfig?: FetchWithRetryConfig
): Promise<ScrapePriceResult> {
  const skuCandidates = extractJumboSkuCandidates(input.url);
  if (skuCandidates.length === 0) {
    return error(shopId, "invalid_jumbo_sku", false, true);
  }

  const headers = getJumboHeaders();
  for (const sku of skuCandidates) {
    const result = await fetchWithRetryDetailed(
      JUMBO_GRAPHQL_URL,
      {
        method: "POST",
        headers: {
          ...headers,
          Accept: "application/json",
          "Content-Type": "application/json",
          Origin: "https://jumbo.com.do",
          Referer: input.url,
          store: resolveJumboStoreCode(),
        },
        body: JSON.stringify({
          query: jumboProductQuery,
          variables: {
            sku,
          },
        }),
      },
      requestConfig
    );

    if (!result.response) {
      return error(shopId, result.failureReason, true, false);
    }

    if (!result.response.ok) {
      return error(
        shopId,
        `http_${result.response.status}`,
        result.response.status >= 500 || result.response.status === 429,
        false
      );
    }

    const parsedResponse = jumboProductResponseSchema.safeParse(
      await result.response.json().catch(() => null)
    );
    if (!parsedResponse.success) {
      return error(shopId, "invalid_payload", false, false);
    }

    const product =
      parsedResponse.data.data.products.items.find(
        (candidate) => candidate.sku === sku
      ) ?? null;

    if (!product) {
      continue;
    }

    return toJumboPriceResult(product, input);
  }

  return notFound(shopId, "product_not_found", true);
}

// Shared by the single lookup and the batched price sync.
export function toJumboPriceResult(
  product: JumboProduct,
  input: Pick<ScrapePriceInput, "presentation" | "purchaseMode" | "purchaseUnit">
): ScrapePriceResult {
  const finalPriceValue =
    product.price_range?.minimum_price.final_price.value ?? null;
  const finalPrice = toPriceString(finalPriceValue);

  if (!finalPrice) {
    return error(shopId, "price_not_found", false, false);
  }

  if (finalPriceValue === 0 && extractJumboImageUrls(product).length === 0) {
    return notFound(shopId, "price_zero_without_images", true);
  }

  const regularPriceValue =
    product.price_range?.minimum_price.regular_price.value ?? null;
  const regularPrice =
    regularPriceValue !== null &&
    regularPriceValue !== undefined &&
    regularPriceValue > Number(finalPrice)
      ? toPriceString(regularPriceValue)
      : null;

  const purchaseTerms = extractMagentoGraphqlPurchaseTerms(product, {
    source: "jumbo_graphql",
    productUnit: input,
  });

  return withStock(
    withPromotion(
      ok(
        shopId,
        finalPrice,
        regularPrice,
        null,
        buildScrapeableJumboProductUrl(product),
        undefined,
        purchaseTerms
      ),
      magentoEnd(product, finalPrice)
    ),
    { outOfStockOnline: magentoOutOfStockOnline(product.stock_status) }
  );
}

export async function fetchJumboProductsBySkus(
  skus: string[],
  requestConfig?: FetchWithRetryConfig
) {
  return fetchMagentoGraphqlItemsBySku(
    {
      url: JUMBO_GRAPHQL_URL,
      storeCode: resolveJumboStoreCode(),
      query: jumboProductsBySkuQuery,
      skus,
      itemSchema: jumboProductItemSchema,
      headers: {
        ...getJumboHeaders(),
        Origin: "https://jumbo.com.do",
        Referer: "https://jumbo.com.do/",
      },
    },
    requestConfig
  );
}
