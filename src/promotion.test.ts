import assert from "node:assert/strict";
import test from "node:test";
import { magentoEnd, timestampEnd } from "./promotion.js";
import type { ScrapePriceResult } from "./types.js";

import "./test-api-endpoints.js";

const { toNacionalGraphqlPriceResult, toNacionalPriceResult } = await import("./shops/nacional.js");
const { toCcnLeftOutResult } = await import("./shops/ccn-rest-stock.js");
const { toJumboPriceResult } = await import("./shops/jumbo.js");
const { toMercaJumboPriceResult } = await import("./shops/merca-jumbo.js");
const { bravoPriceFromPayload } = await import("./shops/bravo.js");
const { toSupermixPriceResult } = await import("./shops/supermix.js");
const { scrapePlazaLamaPrice } = await import("./shops/plaza-lama.js");
const { scrapeGarridoPrice } = await import("./shops/garrido.js");

function success(result: ScrapePriceResult) {
  assert.equal(result.status, "ok");
  return result;
}

test("CCN keeps the calendar day only for the quoted special price, even when stale", () => {
  const fields = { special_price: 75, special_to_date: "2026-01-31 00:00:00" };
  const item = {
    sku: "1234", ...fields,
    price_range: { minimum_price: { final_price: { value: 75 }, regular_price: { value: 100 } } },
  };
  const now = new Date("2026-01-15T12:00Z");
  const prices = [
    toNacionalGraphqlPriceResult(item),
    toJumboPriceResult(item, {}),
    toMercaJumboPriceResult({
      ...fields, sku: item.sku, name: null, urlKey: null, imageUrls: [],
      outOfStockOnline: false, finalPrice: "75", regularPrice: "100", purchaseTermsFields: {},
    }, {}),
    toNacionalPriceResult({
      price: 100, specialPrice: "75", specialFromDate: null, specialToDate: fields.special_to_date,
    }, now),
    toCcnLeftOutResult(3, {
      sku: "1234", status: 1, price: 100, extension_attributes: { website_ids: [51] },
      custom_attributes: Object.entries(fields).map(([attribute_code, value]) => ({ attribute_code, value })),
    }, now),
  ];
  for (const price of prices) {
    assert.deepEqual(success(price).promotion, { source: "special_to_date", endsOn: "2026-01-31" });
  }
  const other = success(toNacionalGraphqlPriceResult({ ...item, special_price: 80 }));
  assert.equal(other.currentPrice, "75");
  assert.equal(other.promotion, undefined);
  for (const special_to_date of [null, {}, "0000-00-00", "2026-02-29", "2026-01-12 12:00:00"]) {
    assert.equal(magentoEnd({ ...fields, special_to_date }, "75"), undefined);
  }
});

test("Bravo ties the date to the reference offer of each store", () => {
  const stores = [1000, 2000, 3000, 4000].map((id, i) => ({
    idTiendaArticuloTienda: id, disponibleArticuloTienda: true, pvpArticuloTienda: 76,
    associatedOferta: [{
      precioReferenciaArticuloTiendaOferta: i === 3 ? 790 : 79,
      pvpArticuloTiendaOferta: i === 2 ? 77 : 76,
      ffinArticuloTiendaOferta: 1801439999000 + i * 1000,
    }],
  }));
  const offer = success(bravoPriceFromPayload({ data: { associatedTienda: stores } }, { shopId: 6, url: "" }));
  assert.deepEqual(offer.promotion, { source: "ffinArticuloTiendaOferta", endsAt: "2027-01-31T23:59:59.000Z" });
  assert.deepEqual(offer.locations?.map((l) => l.promotion), [
    offer.promotion, { source: "ffinArticuloTiendaOferta", endsAt: "2027-02-01T00:00:00.000Z" },
    undefined, undefined,
  ]);
});

test("Supermix does not transfer a parent promotion to a variant", () => {
  const pricing = {
    price: { amount: "68" }, original_price: { amount: "80" }, price_from: false, on_sale: true,
    promotion: { ends_at: "2026-12-31T23:59:59-04:00" },
  };
  const product = {
    id: 1, slug: "test", in_stock: true, pricing,
    variants: [{ id: 2, in_stock: true, pricing: { ...pricing, promotion: null } }],
  };
  assert.deepEqual(success(toSupermixPriceResult(product)).promotion, {
    source: "pricing.promotion.ends_at", endsAt: "2027-01-01T03:59:59.000Z",
  });
  assert.equal(success(toSupermixPriceResult(product, "2")).promotion, undefined);
  assert.equal(success(toSupermixPriceResult({ ...product, pricing: { ...pricing, on_sale: false } })).promotion, undefined);
  for (const invalid of ["2027-02-30T12:01:01Z", "2027-01-01T03:59:59", 12, null]) {
    assert.equal(timestampEnd("pricing.promotion.ends_at", invalid), undefined);
  }
});

test("Plaza Lama and Garrido request and read active promotions by store", async (t) => {
  const end = "2027-03-01T22:00:02.000+00:00";
  const expected = { source: "promotion.endDateTime", endsAt: "2027-03-01T22:00:02.000Z" };
  let isActive = true;
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const responses = body.map(({ query }: { query: string }, i: number) => {
      assert.match(query, /promotion\s*\{\s*endDateTime/);
      const promotion = { endDateTime: i ? null : end, isActive, conditions: [{ price: 334 }] };
      return { data: { getProductsBySKU: [{ sku: "300169", price: 439, promotion }] } };
    });
    return Response.json(responses);
  };
  const input = { url: "", api: "300169" };
  const config = { maxRetries: 1 };
  const plaza = success(await scrapePlazaLamaPrice({ ...input, shopId: 4 }, config));
  assert.equal(plaza.locationId, "PL08-D");
  assert.deepEqual(plaza.promotion, expected);
  const garrido = success(await scrapeGarridoPrice({ ...input, shopId: 8 }, config));
  assert.deepEqual(garrido.promotion, expected);
  assert.deepEqual(garrido.locations?.map((l) => [l.externalId, l.promotion]), [
    ["GAD", expected], ["GLA", undefined],
  ]);
  isActive = false;
  assert.equal(success(await scrapePlazaLamaPrice({ ...input, shopId: 4 }, config)).promotion, undefined);
});

test("an explicit GraphQL rejection of endDateTime falls back once to the price query", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const requests: boolean[] = [];
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const dates = body[0].query.includes("endDateTime");
    requests.push(dates);
    return Response.json(body.map(() => dates
      ? body.length > 1 ? { errors: [{ extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] }
      : { errors: [{ message: 'Cannot query field "endDateTime" on type "Promotion".' }] }
      : { data: { getProductsBySKU: [{
          sku: "300169", price: 439, promotion: { isActive: true, conditions: [{ price: 334 }] },
        }] } }
    ), { status: dates ? 400 : 200 });
  };
  const input = { url: "", api: "300169" };
  for (const result of [
    await scrapePlazaLamaPrice({ ...input, shopId: 4 }, { maxRetries: 1 }),
    await scrapeGarridoPrice({ ...input, shopId: 8 }, { maxRetries: 1 }),
  ]) {
    assert.equal(success(result).currentPrice, "334");
    assert.equal(success(result).promotion, undefined);
    assert.equal(success(result).promotionEndUnknown, true);
  }
  assert.deepEqual(requests, [true, false, true, false]);
});
