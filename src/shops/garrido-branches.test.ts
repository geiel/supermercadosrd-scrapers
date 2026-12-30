import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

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

const { scrapeGarridoPrice } = await import("./garrido.js");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const input = { shopId: 8 as const, url: "https://www.garrido.com.do/p/111069", api: "111069" };
const product = (price: number, extra = {}) => ({
  sku: "111069",
  price,
  isActive: true,
  isAvailable: true,
  promotion: null,
  ...extra,
});
const has = (...products: unknown[]) => ({ data: { getProductsBySKU: products } });

/** Answers every request with these operations and returns the bodies sent. */
function answerWith(answers: unknown) {
  const sent: Array<Array<{ variables: { getProductsBySKUInput: { storeReference: string } } }>> = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(answers), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return sent;
}
const scrape = () => scrapeGarridoPrice(input, { maxRetries: 1, timeoutMs: 1000 });

test("Garrido: both branches are asked in one request", async () => {
  const sent = answerWith([has(product(560)), has(product(560))]);
  const result = await scrape();

  assert.equal(sent.length, 1);
  assert.deepEqual(
    sent[0].map((operation) => operation.variables.getProductsBySKUInput.storeReference),
    ["GAD", "GLA"]
  );
  assert.equal(result.status === "ok" && result.locationId, "GAD");
  assert.equal(result.status === "ok" && "outOfStockOnline" in result, false);
  assert.deepEqual(result.status === "ok" && result.locations, [
    { externalId: "GAD", available: true, stock: null, currentPrice: "560", regularPrice: null },
    { externalId: "GLA", available: true, stock: null, currentPrice: "560", regularPrice: null },
  ]);
});

test("Garrido: only the second branch has it, so its price is used", async () => {
  answerWith([
    has(product(400, { isAvailable: false })),
    has(product(315, { promotion: { isActive: true, conditions: [{ price: 299 }] } })),
  ]);
  const result = await scrape();

  assert.equal(result.status === "ok" && result.currentPrice, "299");
  assert.equal(result.status === "ok" && result.regularPrice, "315");
  assert.equal(result.status === "ok" && result.locationId, "GLA");
  assert.deepEqual(result.status === "ok" && result.locations, [
    { externalId: "GAD", available: false, stock: null, currentPrice: null, regularPrice: null },
    { externalId: "GLA", available: true, stock: null, currentPrice: "299", regularPrice: "315", promotionEndUnknown: true },
  ]);
});

test("Garrido: in no branch, the offer is hidden", async () => {
  answerWith([has(), has()]);
  const result = await scrape();
  assert.equal(result.status, "not_found");
  assert.equal(result.status === "not_found" && result.hide, true);
});

test("Garrido: a branch without an answer is unknown, never out of stock", async () => {
  const failed = { errors: [{ message: "timeout" }], data: null };

  answerWith([has(product(560)), failed]);
  const priced = await scrape();
  assert.equal(priced.status === "ok" && priced.currentPrice, "560");
  assert.equal(priced.status === "ok" && "locations" in priced, false);

  answerWith([has(product(560)), { ...has(), errors: [{ message: "timeout" }] }]);
  const emptyWithErrors = await scrape();
  assert.equal(emptyWithErrors.status === "ok" && "locations" in emptyWithErrors, false);

  // Without the first branch the price and the availability are both unknown.
  for (const answers of [[failed, has(product(560))], [has(), failed], [has()], { errors: [] }]) {
    answerWith(answers);
    const result = await scrape();
    assert.equal(result.status, "error");
    assert.equal(result.status === "error" && result.hide, false);
  }
});
