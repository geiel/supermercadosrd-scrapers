import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  SUPERMIX_PRICE_BANDS,
  extractSupermixPurchaseTerms,
  fetchSupermixCatalog,
  fetchSupermixCatalogPage,
  fetchSupermixProduct,
  isLegacySupermixUrl,
  isSupermixWeightCandidate,
  parseSupermixReference,
  parseSupermixSlug,
  toSupermixPriceResult,
  type SupermixApiConfig,
} from "./shops/supermix.js";

function product(
  price: string | null,
  {
    originalPrice = null,
    inStock = true,
    priceFrom = false,
    slug = "la-garza-arroz-10-lb",
  }: {
    originalPrice?: string | null;
    inStock?: boolean;
    priceFrom?: boolean;
    slug?: string;
  } = {}
) {
  return {
    id: 830781,
    slug,
    title: "LA GARZA ARROZ 10 LB",
    in_stock: inStock,
    pricing: {
      price: price === null ? null : { amount: price, formatted: `RD$ ${price}` },
      original_price:
        originalPrice === null ? null : { amount: originalPrice, formatted: `RD$ ${originalPrice}` },
      price_from: priceFrom,
      on_sale: originalPrice !== null,
      promotion: null,
    },
  };
}

async function withApi(
  handler: (request: IncomingMessage) => { status?: number; headers?: Record<string, string>; json: unknown },
  run: (config: SupermixApiConfig) => Promise<void>
) {
  const server = createServer((request, response) => {
    const reply = handler(request);
    response.writeHead(reply.status ?? 200, {
      "content-type": "application/json",
      ...reply.headers,
    });
    response.end(JSON.stringify(reply.json));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await run({ apiBaseUrl: `http://127.0.0.1:${port}/api/storefront/v1`, retryDelayMs: 1 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("parses Supermix product and variant references", () => {
  assert.deepEqual(parseSupermixReference(" 830781 "), { productId: "830781", variantId: null });
  assert.deepEqual(parseSupermixReference("860172:1421238"), {
    productId: "860172",
    variantId: "1421238",
  });
  assert.equal(parseSupermixReference("gid://shopify/Product/10210162114741"), null);
  assert.equal(parseSupermixReference(null), null);
});

function variantProduct() {
  const variant = (id: number, price: string, inStock = true, originalPrice: string | null = null) => ({
    id,
    sku: `T${id}`,
    is_master: false,
    in_stock: inStock,
    pricing: {
      price: { amount: price },
      original_price: originalPrice === null ? null : { amount: originalPrice },
    },
  });

  return {
    ...product("70", { priceFrom: true, slug: "tee-de-cobre-sencilla-1-2-foset" }),
    variants: [
      variant(1421237, "70.00", false),
      variant(1421238, "65.00", true, "70.00"),
      variant(1421239, "159.00", false),
    ],
  };
}

test("prices the linked variant of a product with several variants", () => {
  const result = toSupermixPriceResult(variantProduct(), "1421238");

  assert.equal(result.status === "ok" && result.currentPrice, "65.00");
  assert.equal(result.status === "ok" && result.regularPrice, "70.00");
  assert.equal(
    result.status === "ok" && result.canonicalUrl,
    "https://supermix.com.do/p/tee-de-cobre-sencilla-1-2-foset"
  );
});

test("keeps an out-of-stock variant's price and hides a gone one", () => {
  const outOfStock = toSupermixPriceResult(variantProduct(), "1421239");
  assert.equal(outOfStock.status, "ok");
  assert.equal(outOfStock.status === "ok" && outOfStock.outOfStockOnline, true);

  const inStock = toSupermixPriceResult(variantProduct(), "1421238");
  assert.equal(inStock.status === "ok" && inStock.outOfStockOnline, false);

  const gone = toSupermixPriceResult(variantProduct(), "999");
  assert.equal(gone.status === "not_found" && gone.reason, "variant_not_found");
});

test("extracts the slug only from current Supermix product URLs", () => {
  assert.equal(
    parseSupermixSlug("https://supermix.com.do/p/La-Garza-Arroz-10-LB?x=1"),
    "la-garza-arroz-10-lb"
  );
  assert.equal(parseSupermixSlug("https://supermix.com.do/products/capitan-crunch-11-7-oz"), null);
  assert.equal(parseSupermixSlug("https://supermix.com.do/t/arroz-fd2d12bf"), null);
  assert.equal(parseSupermixSlug("https://example.com/p/la-garza-arroz-10-lb"), null);
  assert.equal(parseSupermixSlug("not a url"), null);
});

test("recognizes Shopify-era product URLs as legacy links", () => {
  assert.equal(isLegacySupermixUrl("https://supermix.com.do/products/capitan-crunch-11-7-oz"), true);
  assert.equal(isLegacySupermixUrl("https://supermix.com.do/p/la-garza-arroz-10-lb"), false);
  assert.equal(isLegacySupermixUrl("https://example.com/products/capitan-crunch"), false);
});

test("uses the sale price as current price and the original price as regular price", () => {
  const result = toSupermixPriceResult(product("459.01", { originalPrice: "469.00" }));

  assert.equal(result.status, "ok");
  assert.equal(result.status === "ok" && result.currentPrice, "459.01");
  assert.equal(result.status === "ok" && result.regularPrice, "469.00");
  assert.equal(
    result.status === "ok" && result.canonicalUrl,
    "https://supermix.com.do/p/la-garza-arroz-10-lb"
  );
});

test("ignores original prices that are not higher than the price", () => {
  const result = toSupermixPriceResult(product("90", { originalPrice: "90.00" }));

  assert.equal(result.status === "ok" && result.currentPrice, "90.00");
  assert.equal(result.status === "ok" && result.regularPrice, null);
});

test("keeps an out-of-stock product's price, out of stock online", () => {
  const result = toSupermixPriceResult(product("90", { inStock: false }));

  assert.equal(result.status === "ok" && result.currentPrice, "90.00");
  assert.equal(result.status === "ok" && result.outOfStockOnline, true);
});

test("hides removed and unpriced products", () => {
  for (const [input, reason] of [
    [null, "product_not_found"],
    [product(null), "price_not_found"],
    [product("0.00"), "price_not_found"],
  ] as const) {
    const result = toSupermixPriceResult(input);
    assert.equal(result.status, "not_found");
    assert.equal(result.status === "not_found" && result.reason, reason);
    assert.equal(result.status === "not_found" && result.hide, true);
  }
});

test("refuses to guess a price for products priced from several variants", () => {
  const result = toSupermixPriceResult(product("100", { priceFrom: true }));

  assert.equal(result.status, "error");
  assert.equal(result.status === "error" && result.reason, "multiple_variants");
  assert.equal(result.status === "error" && result.hide, true);
});

test("reports an unexpected payload without hiding the price", () => {
  const result = toSupermixPriceResult({ id: "830781", pricing: {} });

  assert.equal(result.status === "error" && result.reason, "invalid_payload");
  assert.equal(result.status === "error" && result.hide, false);
});

test("price bands cover every price without gaps", () => {
  assert.equal(SUPERMIX_PRICE_BANDS[0].from, null);
  assert.equal(SUPERMIX_PRICE_BANDS.at(-1)?.to, null);
  for (const [index, band] of SUPERMIX_PRICE_BANDS.slice(1).entries()) {
    assert.equal(band.from, SUPERMIX_PRICE_BANDS[index].to);
  }
});

test("pages a price band oldest first, 100 products per request", async () => {
  const urls: string[] = [];

  await withApi(
    (request) => {
      urls.push(request.url ?? "");
      return {
        json: { products: [product("10")], pagination: { page: 3, total_count: 4321, total_pages: 44 } },
      };
    },
    async (config) => {
      const fetched = await fetchSupermixCatalogPage({ from: 100, to: 200 }, 3, config);
      assert.equal(fetched.ok, true);
      assert.equal(fetched.ok && fetched.totalPages, 44);
      assert.equal(fetched.ok && fetched.products.length, 1);
    }
  );

  assert.deepEqual(urls, [
    "/api/storefront/v1/products?per_page=100&sort_order=created_at%3Aasc&page=3&price_from=100&price_to=200",
  ]);
});

test("refuses a listing cut at the store's 10,000 product limit", async () => {
  await withApi(
    () => ({
      json: { products: [product("10")], pagination: { page: 1, total_count: 10000, total_pages: 100 } },
    }),
    async (config) => {
      assert.deepEqual(await fetchSupermixCatalogPage({ from: null, to: null }, 1, config), {
        ok: false,
        reason: "price_band_too_large",
      });
    }
  );
});

test("reads every band to its last page, even if the store repeats pages past the end", async () => {
  const requested: string[] = [];

  await withApi(
    (request) => {
      const params = new URL(request.url!, "http://localhost").searchParams;
      const from = params.get("price_from");
      const to = params.get("price_to");
      requested.push(`${from}-${to}:${params.get("page")}`);
      const empty = from === "1000";
      return {
        json: {
          products: empty ? [] : [product("10")],
          pagination: { total_count: empty ? 0 : 150, total_pages: empty ? 0 : 2 },
        },
      };
    },
    async (config) => {
      const catalog = await fetchSupermixCatalog(config, async () => {});
      assert.equal(catalog.failure, null);
      assert.equal(catalog.pages, 9);
      assert.equal(catalog.products.length, 8);
    }
  );

  assert.deepEqual(requested, [
    "null-100:1",
    "null-100:2",
    "100-200:1",
    "100-200:2",
    "200-400:1",
    "200-400:2",
    "400-1000:1",
    "400-1000:2",
    "1000-null:1",
  ]);
});

test("a band that fails stops the catalog and names the failure", async () => {
  await withApi(
    (request) => {
      const capped = request.url!.includes("price_from=200");
      return {
        json: {
          products: [product("10")],
          pagination: { total_count: capped ? 10000 : 1, total_pages: capped ? 100 : 1 },
        },
      };
    },
    async (config) => {
      const catalog = await fetchSupermixCatalog(config, async () => {});
      assert.equal(catalog.failure, "catalog_200-400_page_1:price_band_too_large");
      assert.equal(catalog.pages, 2);
    }
  );
});

test("treats a product 404 as gone, not as a request failure", async () => {
  await withApi(
    () => ({ status: 404, json: { error: "Not found" } }),
    async (config) => {
      assert.deepEqual(await fetchSupermixProduct("old-slug", config), {
        ok: true,
        product: null,
      });
    }
  );
});

test("retries throttled requests and then succeeds", async () => {
  let calls = 0;

  await withApi(
    () => {
      calls += 1;
      return calls === 1
        ? { status: 429, json: {} }
        : { json: product("10") };
    },
    async (config) => {
      const fetched = await fetchSupermixProduct("830781", config);
      assert.equal(fetched.ok, true);
    }
  );

  assert.equal(calls, 2);
});

test("does not retry forbidden requests", async () => {
  let calls = 0;

  await withApi(
    () => {
      calls += 1;
      return { status: 403, json: {} };
    },
    async (config) => {
      assert.deepEqual(await fetchSupermixCatalogPage({ from: null, to: 100 }, 1, config), {
        ok: false,
        reason: "http_403",
      });
    }
  );

  assert.equal(calls, 1);
});

// Shapes copied from the live product API (filete de pechuga Cibao, deli cheese).
function weighedDetail({
  price = "169.00",
  pricePerUnit = price,
  minimum = 1.5,
  step = 1.5,
  unit = "lb",
  variableWeight = true,
}: {
  price?: string;
  pricePerUnit?: string;
  minimum?: number;
  step?: number;
  unit?: string;
  variableWeight?: boolean;
} = {}) {
  return {
    id: 831473,
    slug: "filete-de-pechuga-fresca-c-b",
    title: "FILETE DE PECHUGA  FRESCA C/B",
    in_stock: true,
    pricing: { price: { amount: price }, original_price: null, price_from: false },
    supermarket: { weight_unit: unit, other_preparation: "Otro" },
    variants: [
      {
        id: 1314335,
        sku: "002019",
        in_stock: true,
        pricing: { price: { amount: price }, original_price: null },
        supermarket: {
          variable_weight: variableWeight,
          price_per_unit: { amount: pricePerUnit, formatted: `RD$ ${pricePerUnit}` },
          average_weight_per_unit: 0,
          weight_step: step,
          minimum_weight: minimum,
        },
      },
    ],
  };
}

test("only listing products without quick add may be sold by weight", () => {
  const listing = (quickAdd: number | null, priceFrom = false) => ({
    ...product("169.00", { priceFrom }),
    quick_add_variant_id: quickAdd,
  });
  assert.equal(isSupermixWeightCandidate(listing(null)), true);
  assert.equal(isSupermixWeightCandidate(listing(1303526)), false);
  assert.equal(isSupermixWeightCandidate(listing(null, true)), false);
  assert.equal(isSupermixWeightCandidate(product("169.00")), false);
});

test("reads per-pound terms from a variable-weight product", () => {
  const terms = extractSupermixPurchaseTerms(weighedDetail(), "169.00");
  assert.equal(terms?.mode, "measure");
  assert.equal(terms?.unit, "LB");
  assert.equal(terms?.minimum, "1.5");
  assert.equal(terms?.increment, "1.5");
  assert.equal(terms?.priceReferenceQuantity, "1");
  assert.equal(terms?.source, "supermix_vendabo_product");
  assert.equal(terms?.evidence.sku, "002019");
});

test("deli products without a step use their minimum as the step", () => {
  const terms = extractSupermixPurchaseTerms(weighedDetail({ price: "329.22", minimum: 0.1, step: 0 }), "329.22");
  assert.equal(terms?.minimum, "0.1");
  assert.equal(terms?.increment, "0.1");
});

test("reads per-kilogram terms", () => {
  assert.equal(extractSupermixPurchaseTerms(weighedDetail({ unit: "kg" }), "169.00")?.unit, "KG");
});

test("products without variable weight are sold per unit", () => {
  const terms = extractSupermixPurchaseTerms(weighedDetail({ variableWeight: false }), "169.00");
  assert.equal(terms?.mode, "unit");
  assert.equal(terms?.unit, "UND");
  assert.equal(terms?.minimum, "1");

  // Unit products have no weight data at all (live shape: both null).
  const plain = {
    ...weighedDetail(),
    supermarket: null,
    variants: [{ ...weighedDetail().variants[0], supermarket: null }],
  };
  assert.equal(extractSupermixPurchaseTerms(plain, "169.00")?.mode, "unit");
  const nullUnit = { ...plain, supermarket: { weight_unit: null } };
  assert.equal(extractSupermixPurchaseTerms(nullUnit, "169.00")?.mode, "unit");
});

test("unclear weight data gives no terms", () => {
  const terms = (detail: unknown, shownPrice = "169.00") => extractSupermixPurchaseTerms(detail, shownPrice);
  assert.equal(terms(weighedDetail({ pricePerUnit: "199.00" })), undefined);
  assert.equal(terms(weighedDetail({ pricePerUnit: "unavailable" })), undefined);
  assert.equal(terms(weighedDetail({ price: "0.00" }), "0.00"), undefined);
  assert.equal(terms(weighedDetail({ unit: "oz" })), undefined);
  assert.equal(terms(weighedDetail({ minimum: 0, step: 0 })), undefined);
  assert.equal(terms(product("169.00")), undefined);

  // The price saved with the terms comes from the product, not the variant.
  assert.equal(terms(weighedDetail(), "253.50"), undefined);

  // A weight unit without the variant's weight data is an incomplete payload.
  const incomplete = { ...weighedDetail(), variants: [{ ...weighedDetail().variants[0], supermarket: null }] };
  assert.equal(terms(incomplete), undefined);

  // Omitted weight fields are not the explicit nulls unit products send.
  const { supermarket: _product, ...noProductWeight } = weighedDetail();
  const { supermarket: _variant, ...noVariantWeight } = weighedDetail().variants[0];
  assert.equal(terms({ ...noProductWeight, variants: [noVariantWeight] }), undefined);
  assert.equal(terms({ ...noProductWeight, variants: [{ ...noVariantWeight, supermarket: null }] }), undefined);
  assert.equal(terms({ ...weighedDetail(), supermarket: null, variants: [noVariantWeight] }), undefined);
});

test("several variants need the linked variant id", () => {
  const detail = weighedDetail();
  const twoVariants = { ...detail, variants: [detail.variants[0], { ...detail.variants[0], id: 99 }] };
  assert.equal(extractSupermixPurchaseTerms(twoVariants, "169.00"), undefined);
  assert.equal(extractSupermixPurchaseTerms(twoVariants, "169.00", "1314335")?.mode, "measure");
  assert.equal(extractSupermixPurchaseTerms(twoVariants, "169.00", "12345"), undefined);
});
