import assert from "node:assert/strict";
import test from "node:test";

for (const name of [
  "SIRENA_PRODUCT_API_URL_TEMPLATE",
  "SIRENA_CATEGORY_TREE_API_URL_TEMPLATE",
  "SIRENA_PRODUCTS_SEARCH_API_URL",
  "NACIONAL_REST_API_URL",
  "PLAZA_LAMA_GRAPHQL_URL",
  "PLAZA_LAMA_DPL_API_KEY",
  "PRICESMART_PRODUCT_API_URL",
  "PRICESMART_DISCOVERY_API_URL",
]) {
  process.env[name] ??= "https://example.com";
}

const { bravoPriceFromPayload, bravoLocationInStock } = await import("./shops/bravo.js");
const { parseClubInventory, pricesmartClubLocations, scrapePricesmartPrice } = await import("./shops/pricesmart.js");
const { toSirenaVtexPriceResult } = await import("./shops/sirena.js");
const { toNacionalGraphqlPriceResult } = await import("./shops/nacional.js");
const { magentoOutOfStockOnline } = await import("./shops/magento-graphql-batch.js");

const input = { shopId: 6 as const, url: "https://bravova.com/p/1", api: null };

function bravoPayload(
  tiendas: Array<{ id: number; disponible?: boolean; stock?: number; pvp?: number; oferta?: number }>
) {
  return {
    data: {
      idArticulo: 1025,
      associatedTienda: tiendas.map((tienda) => ({
        idTiendaArticuloTienda: tienda.id,
        pvpArticuloTienda: tienda.pvp ?? 78,
        ...(tienda.disponible === undefined ? {} : { disponibleArticuloTienda: tienda.disponible }),
        ...(tienda.stock === undefined ? {} : { stockArticuloTienda: tienda.stock }),
        associatedOferta:
          tienda.oferta === undefined ? [] : [{ precioReferenciaArticuloTiendaOferta: tienda.oferta }],
      })),
    },
  };
}

test("Bravo: every branch is kept, and out of stock in one is not out of stock online", () => {
  const result = bravoPriceFromPayload(
    bravoPayload([
      { id: 1000, disponible: false, stock: 0 },
      { id: 1010, disponible: true, stock: 64 },
      { id: 1008, disponible: true, stock: 107, pvp: 199, oferta: 249 },
    ]),
    input
  );

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.currentPrice, "78");
  assert.equal(result.locationId, "1000");
  assert.equal(result.outOfStockOnline, false);
  assert.deepEqual(result.locations, [
    { externalId: "1000", available: false, stock: 0, currentPrice: "78", regularPrice: null },
    { externalId: "1010", available: true, stock: 64, currentPrice: "78", regularPrice: null },
    { externalId: "1008", available: true, stock: 107, currentPrice: "199", regularPrice: "249" },
  ]);
});

test("Bravo: a box price as the offer reference is not an «antes»", () => {
  const regular = (pvp: number, oferta: number) => {
    const result = bravoPriceFromPayload(bravoPayload([{ id: 1000, pvp, oferta }]), input);
    return result.status === "ok" ? result.regularPrice : "not ok";
  };
  // Boxes: uvas (idArticulo 8947) RD$218/lb → RD$3,582 for 18 lb; sidra RD$169 → RD$1,800 for 12.
  assert.equal(regular(218, 3582), null);
  assert.equal(regular(169, 1800), null);
  // Real sales from Bravo's history: half price ending in 9, Rexona 125 → 49, brócoli 269 → 79.
  assert.equal(regular(199, 399), "399");
  assert.equal(regular(49, 125), "125");
  assert.equal(regular(79, 269), "269");
  // The cut: five times the price is kept, above it is not.
  assert.equal(regular(100, 500), "500");
  assert.equal(regular(100, 501), null);
  // No price, no «antes».
  assert.equal(regular(0, 250), null);

  // Each branch is judged on its own price.
  const branches = bravoPriceFromPayload(
    bravoPayload([
      { id: 1000, disponible: true, stock: 50, pvp: 218, oferta: 3582 },
      { id: 1010, disponible: true, stock: 9, pvp: 199, oferta: 399 },
    ]),
    input
  );
  assert.equal(branches.status === "ok" && branches.regularPrice, null);
  assert.deepEqual(
    branches.status === "ok" && branches.locations?.map((l) => l.regularPrice),
    [null, "399"]
  );
});

test("Bravo: out of stock online only when no branch has it", () => {
  const result = bravoPriceFromPayload(
    bravoPayload([
      { id: 1000, disponible: false, stock: 3 },
      { id: 1010, disponible: true, stock: 0 },
    ]),
    input
  );

  assert.equal(result.status === "ok" && result.outOfStockOnline, true);
  assert.equal(
    bravoLocationInStock({ externalId: "1", available: true, stock: null, currentPrice: null, regularPrice: null }),
    true
  );
});

test("Bravo: a branch without availability makes the whole answer unknown", () => {
  const partial = bravoPriceFromPayload(
    bravoPayload([{ id: 1000, disponible: false, stock: 0 }, { id: 1010 }]),
    input
  );
  assert.equal(partial.status === "ok" && "outOfStockOnline" in partial, false);
  assert.equal(partial.status === "ok" && "locations" in partial, false);
});

test("Bravo: no availability fields means nothing is known", () => {
  const result = bravoPriceFromPayload(bravoPayload([{ id: 1000 }]), input);

  assert.equal(result.status === "ok" && "outOfStockOnline" in result, false);
  assert.equal(result.status === "ok" && "locations" in result, false);
});

const pricesmartInventory = (clubs: Record<string, number>) => ({
  channels: {
    results: Object.entries(clubs).map(([key, units]) => ({
      channel: { key },
      availability: { isOnStock: units > 0, availableQuantity: units },
    })),
  },
});

test("PriceSmart: one row per Dominican club that lists the product, priced or not", () => {
  const candidate = (club: string) => ({
    country: "DO",
    club,
    currentPrice: "1250",
    regularPrice: "1400",
    available: true,
    soldByWeight: null,
    sourceUnit: null,
    parsedSourceUnit: null,
  });
  const availability = (club: string | undefined, value: unknown, country = "DO") => ({ country, club, value });

  const clubs = pricesmartClubLocations(
    [
      availability("6801", "true"),
      availability("6802", "false"),
      availability("6804", "true"),
      availability("68", "true"),
      availability("6805", null),
      availability("7001", "true", "CR"),
      availability("6801", "false"),
      availability("6806", "true"),
      availability("6807", "true"),
    ],
    // Only Los Prados has a price: Arroyo Hondo's stock still counts.
    [candidate("6801")],
    parseClubInventory(
      pricesmartInventory({ "68": 50, "6801": 0, "6802": 9999, "6804": 17, "6805": 3, "6806": 9999, "7001": 8 })
    )
  );

  assert.deepEqual(clubs, [
    // Listed, but nothing left: out of stock (Anthon Berg 440452, 2026-12-23).
    { externalId: "6801", available: false, stock: 0, currentPrice: "1250", regularPrice: "1400" },
    // 9999 is not a count, and a club that does not sell it stays out.
    { externalId: "6802", available: false, stock: null, currentPrice: null, regularPrice: null },
    { externalId: "6804", available: true, stock: 17, currentPrice: null, regularPrice: null },
    { externalId: "6806", available: true, stock: null, currentPrice: null, regularPrice: null },
    // 6807 is listed without inventory: not known, so no row.
  ]);
});

test("PriceSmart: a product out of stock in every club is out of stock online, and no inventory is no signal", async () => {
  const clubs = ["6801", "6802", "68"];
  const byClub = (value: string) =>
    JSON.stringify(clubs.map((club) => ({ country: "DO", club, value })));
  const realFetch = globalThis.fetch;
  const scrape = async (availability: unknown) => {
    globalThis.fetch = async () =>
      Response.json({
        data: {
          products: {
            results: [
              {
                masterData: {
                  current: {
                    allVariants: [
                      {
                        attributesRaw: [
                          { name: "unit_price", value: byClub("1045.0") },
                          { name: "product_availability", value: byClub("true") },
                        ],
                        availability,
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
      });
    try {
      const result = await scrapePricesmartPrice({
        shopId: 5,
        url: "https://www.pricesmart.com/es-do/producto/x-440452/440452",
        api: "440452",
      });
      assert.equal(result.status, "ok");
      if (result.status !== "ok") throw new Error("not ok");
      assert.equal(result.currentPrice, "1045.0");
      assert.equal(result.locationId, "6801");
      return result;
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  const out = await scrape(pricesmartInventory({ "6801": 0, "6802": 0, "68": 0 }));
  assert.equal(out.outOfStockOnline, true);
  assert.equal(out.locations?.length, 2);

  const some = await scrape(pricesmartInventory({ "6801": 0, "6802": 4, "68": 4 }));
  assert.equal(some.outOfStockOnline, false);

  // Partial, missing or changed inventory: the price is saved and the stored clubs stay.
  for (const unknown of [pricesmartInventory({ "6801": 5 }), undefined, null, { channels: "new shape" }]) {
    const result = await scrape(unknown);
    assert.equal("outOfStockOnline" in result, false);
    assert.equal("locations" in result, false);
  }
});

test("Sirena VTEX: IsAvailable false keeps the price, out of stock online", () => {
  const product = (isAvailable: boolean | undefined) => ({
    productId: "18772",
    productName: "Producto",
    linkText: "producto-2098694",
    link: "https://www.sirena.do/producto-2098694/p",
    productReference: "2098694",
    categories: [],
    items: [
      {
        itemId: "13055",
        measurementUnit: "un",
        unitMultiplier: 1,
        images: [],
        sellers: [
          {
            sellerDefault: true,
            commertialOffer: {
              Price: 120,
              ListPrice: 120,
              ...(isAvailable === undefined ? {} : { IsAvailable: isAvailable }),
            },
          },
        ],
      },
    ],
  });

  const out = toSirenaVtexPriceResult(product(false) as never, {});
  assert.equal(out.status === "ok" && out.currentPrice, "120.00");
  assert.equal(out.status === "ok" && out.outOfStockOnline, true);

  const inStock = toSirenaVtexPriceResult(product(true) as never, {});
  assert.equal(inStock.status === "ok" && inStock.outOfStockOnline, false);

  const unknown = toSirenaVtexPriceResult(product(undefined) as never, {});
  assert.equal(unknown.status === "ok" && "outOfStockOnline" in unknown, false);
});

test("Magento stores read stock_status, and anything else is no signal", () => {
  assert.equal(magentoOutOfStockOnline("OUT_OF_STOCK"), true);
  assert.equal(magentoOutOfStockOnline("IN_STOCK"), false);
  assert.equal(magentoOutOfStockOnline(null), undefined);
  assert.equal(magentoOutOfStockOnline("SOMETHING_NEW"), undefined);

  const result = toNacionalGraphqlPriceResult({
    sku: "2010123",
    stock_status: "OUT_OF_STOCK",
    price_range: { minimum_price: { final_price: { value: 99 }, regular_price: { value: 99 } } },
  });
  assert.equal(result.status === "ok" && result.currentPrice, "99");
  assert.equal(result.status === "ok" && result.outOfStockOnline, true);
});

const { toCcnEmptyListingResult, toCcnLeftOutResult, readCcnRestListing } = await import(
  "./shops/ccn-rest-stock.js"
);

test("CCN: a product GraphQL left out is out of stock online while its website still sells it", () => {
  const item = (status: number, websites: number[], extra: Array<{ attribute_code: string; value: unknown }> = []) => ({
    sku: "2165645",
    status,
    price: 499.95,
    extension_attributes: { website_ids: websites },
    custom_attributes: extra,
  });

  const out = toCcnLeftOutResult(2, item(1, [1, 51]));
  assert.equal(out.status === "ok" && out.currentPrice, "499.95");
  assert.equal(out.status === "ok" && out.outOfStockOnline, true);

  const onSale = toCcnLeftOutResult(
    2,
    item(1, [1], [
      { attribute_code: "special_price", value: "449.950000" },
      { attribute_code: "special_from_date", value: "2026-11-13 00:00:00" },
      { attribute_code: "special_to_date", value: "2026-11-27 00:00:00" },
    ]),
    new Date("2026-11-26T12:00:00Z")
  );
  assert.equal(onSale.status === "ok" && onSale.currentPrice, "449.95");
  assert.equal(onSale.status === "ok" && onSale.regularPrice, "499.95");

  // Disabled, or no longer on that store's website: gone, hidden.
  const disabled = toCcnLeftOutResult(3, item(2, [51]));
  assert.equal(disabled.status === "not_found" && disabled.hide, true);
  const otherWebsite = toCcnLeftOutResult(7, item(1, [1]));
  assert.equal(otherWebsite.status === "not_found" && otherWebsite.hide, true);
  assert.equal(toCcnLeftOutResult(7, item(1, [1, 51, 59])).status, "ok");
});

const { toMercaJumboPriceResult } = await import("./shops/merca-jumbo.js");

test("Merca Jumbo: branches decide out of stock online when they are known", () => {
  const product = (locations?: Array<{ externalId: string; available: boolean; stock: number | null }>) => ({
    outOfStockOnline: false,
    sku: "2006566",
    name: "Tomates",
    urlKey: null,
    imageUrls: [],
    finalPrice: "95",
    regularPrice: "95",
    purchaseTermsFields: { sku: "2006566" },
    ...(locations
      ? { locations: locations.map((location) => ({ ...location, currentPrice: null, regularPrice: null })) }
      : {}),
  });

  const some = toMercaJumboPriceResult(product([
    { externalId: "902", available: true, stock: 12 },
    { externalId: "904", available: true, stock: 0 },
  ]) as never, {});
  assert.equal(some.status === "ok" && some.outOfStockOnline, false);
  assert.equal(some.status === "ok" && some.locations?.length, 2);

  const none = toMercaJumboPriceResult(product([
    { externalId: "902", available: false, stock: 5 },
    { externalId: "904", available: true, stock: 0 },
  ]) as never, {});
  assert.equal(none.status === "ok" && none.outOfStockOnline, true);

  // Branches unread: the stored flag and branch rows stay together.
  const unread = toMercaJumboPriceResult(product() as never, {});
  assert.equal(unread.status === "ok" && "outOfStockOnline" in unread, false);
  assert.equal(unread.status === "ok" && "locations" in unread, false);

  // In no branch at all: stock_status decides, and the old branch rows go with it.
  const nowhere = toMercaJumboPriceResult(product([]) as never, {});
  assert.equal(nowhere.status === "ok" && nowhere.outOfStockOnline, false);
  assert.deepEqual(nowhere.status === "ok" && nowhere.locations, []);

  // In no branch and no known stock_status: nothing changes.
  const unknown = toMercaJumboPriceResult({ ...product([]), outOfStockOnline: undefined } as never, {});
  assert.equal(unknown.status === "ok" && "outOfStockOnline" in unknown, false);
  assert.equal(unknown.status === "ok" && "locations" in unknown, false);
});

test("CCN: what REST leaves unsaid never hides an offer", () => {
  const unknownSite = toCcnLeftOutResult(3, { sku: "1", status: 1, price: 10 });
  assert.equal(unknownSite.status === "error" && unknownSite.hide, false);
  const noStatus = toCcnLeftOutResult(3, { sku: "1", price: 10, extension_attributes: { website_ids: [51] } });
  assert.equal(noStatus.status === "error" && noStatus.hide, false);
  const noPrice = toCcnLeftOutResult(3, { sku: "1", status: 1, extension_attributes: { website_ids: [51] } });
  assert.equal(noPrice.status === "error" && noPrice.hide, false);
  // Merca's left-out product: no branch has it.
  const merca = toCcnLeftOutResult(7, { sku: "1", status: 1, price: 10, extension_attributes: { website_ids: [59] } });
  assert.deepEqual(merca.status === "ok" && merca.locations, []);
});

test("CCN REST: a SKU the store has twice is decided alone, never failing the request", () => {
  const copy = (sku: string, websites: number[] | undefined, status = 1) => ({
    sku,
    status,
    price: 1270,
    ...(websites ? { extension_attributes: { website_ids: websites } } : {}),
  });
  const listing = (items: unknown[], total = items.length) =>
    readCcnRestListing(7, { items, total_count: total });

  // Merca Jumbo 2026-12-01: 3309947 twice, a new copy on no website.
  const live = listing([copy("3309947", []), copy("3309947", [51, 59]), copy("3353887", [51])]);
  assert.equal(live.ok, true);
  if (!live.ok) return;
  assert.deepEqual(live.items.get("3309947")?.extension_attributes?.website_ids, [51, 59]);
  assert.equal(toCcnLeftOutResult(7, live.items.get("3309947")!).status, "ok");
  assert.equal(toCcnLeftOutResult(7, live.items.get("3353887")!).status, "not_found");

  // Every copy off this store: gone.
  const gone = listing([copy("1", [51]), copy("1", [], 2)]);
  assert.equal(gone.ok && toCcnLeftOutResult(7, gone.items.get("1")!).status, "not_found");
  const statusless = { sku: "1", price: 1270, extension_attributes: { website_ids: [] } };
  for (const items of [[statusless, copy("1", [51])], [copy("1", [51]), statusless]]) {
    const either = listing(items);
    assert.equal(either.ok && toCcnLeftOutResult(7, either.items.get("1")!).status, "not_found");
  }

  // Copies REST leaves unclear, or two on the store: unreadable, kept as is.
  const unclear = listing([copy("1", undefined), copy("1", [51, 59]), copy("2", [59]), copy("2", [59]), copy("3", [59]), { sku: "4", price: {} }, copy("4", [59])]);
  assert.equal(unclear.ok, true);
  if (!unclear.ok) return;
  assert.equal(unclear.items.get("1"), null);
  assert.equal(unclear.items.get("2"), null);
  assert.equal(unclear.items.get("4"), null);
  assert.ok(unclear.items.get("3"));
});

test("CCN REST: only a listing holding every item it counts proves an absence", () => {
  const item = { sku: "1", status: 1, price: 10, extension_attributes: { website_ids: [59] } };
  assert.deepEqual(readCcnRestListing(7, { items: [item], total_count: 2 }), {
    ok: false,
    reason: "incomplete_listing",
  });
  assert.deepEqual(readCcnRestListing(7, { total_count: 0 }), { ok: false, reason: "incomplete_listing" });
  assert.deepEqual(readCcnRestListing(7, { items: [{ price: 1 }], total_count: 1 }), {
    ok: false,
    reason: "unidentified_items",
  });
  assert.deepEqual(readCcnRestListing(7, null), { ok: false, reason: "invalid_payload" });
  const empty = readCcnRestListing(7, { items: [], total_count: 0 });
  assert.equal(empty.ok && empty.items.size, 0);
});

test("CCN: an empty GraphQL listing hides only the products REST says are gone", () => {
  const item = (status: number, websites: number[]) => ({
    sku: "2209567",
    status,
    price: 64.95,
    extension_attributes: { website_ids: websites },
  });

  // Still sold: neither hidden nor marked out of stock, the stored price stays.
  const sold = toCcnEmptyListingResult(3, item(1, [1, 51]));
  assert.equal(sold.status === "error" && sold.reason, "empty_items");
  assert.equal(sold.status === "error" && sold.hide, false);

  // Disabled, or off the store's website: gone.
  for (const gone of [item(2, [51]), item(1, [1])]) {
    const result = toCcnEmptyListingResult(3, gone);
    assert.equal(result.status === "not_found" && result.hide, true);
  }
});
