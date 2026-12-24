import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

process.env.CARREFOUR_PLAZA_DUARTE_COLLECTION_ID = "duarte-id";
const { parseCarrefourBranchCollections, scrapeCarrefourPrice } = await import("./carrefour.js");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.CARREFOUR_BRANCH_COLLECTION_IDS;
});

const product = (salePrice: number, offerPrice = 0, extra = {}) => ({
  hits: [{ document: { internalCode: "441156", salePrice, offerPrice, maxPurchase: 10, ...extra } }],
});
const none = { hits: [] };
const failed = { code: 404, error: "Not found." };

function answerWith(body: unknown) {
  const sent: Array<{ url: string; body: string | undefined }> = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), body: init?.body as string | undefined });
    return Response.json(body);
  }) as typeof fetch;
  return sent;
}
const scrape = (locationId?: string) =>
  scrapeCarrefourPrice(
    { shopId: 10, url: "https://www.carrefour.do/?s=441156", api: "441156", locationId },
    { maxRetries: 1, timeoutMs: 1000 }
  );

test("Carrefour: the branch setting is read, and nothing comes from an empty one", () => {
  assert.deepEqual(parseCarrefourBranchCollections("market=m-id, city_correa=c-id"), [
    { externalId: "market", collection: "m-id" },
    { externalId: "city_correa", collection: "c-id" },
  ]);
  assert.deepEqual(parseCarrefourBranchCollections(undefined), []);
  assert.deepEqual(parseCarrefourBranchCollections(""), []);
});

test("Carrefour: without the setting only Plaza Duarte is read, and no branch is stored", async () => {
  const sent = answerWith(product(599.95, 394.95));
  const result = await scrape();
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /collections\/duarte-id\/documents/);
  assert.equal(result.status === "ok" && result.currentPrice, "394.95");
  assert.equal("locations" in result, false);
});

test("Carrefour: every store in one request, and the offer keeps Plaza Duarte's price", async () => {
  process.env.CARREFOUR_BRANCH_COLLECTION_IDS = "market=m-id,city_correa=c-id";
  // The market is cheaper; the offer does not move to it.
  const sent = answerWith({ results: [product(599.95, 394.95), product(629.95, 374.95), none] });
  const result = await scrape("plaza_duarte");

  assert.equal(sent.length, 1);
  assert.deepEqual(
    JSON.parse(sent[0].body!).searches.map((search: { collection: string }) => search.collection),
    ["duarte-id", "m-id", "c-id"]
  );
  assert.ok(result.status === "ok");
  assert.equal(result.currentPrice, "394.95");
  assert.equal(result.locationId, "plaza_duarte");
  assert.equal("outOfStockOnline" in result, false);
  assert.deepEqual(result.locations, [
    { externalId: "plaza_duarte", available: true, stock: null, currentPrice: "394.95", regularPrice: "599.95" },
    { externalId: "market", available: true, stock: null, currentPrice: "374.95", regularPrice: "629.95" },
    { externalId: "city_correa", available: false, stock: null, currentPrice: null, regularPrice: null },
  ]);
});

test("Carrefour: a store that fails is unknown; Plaza Duarte alone decides the offer", async () => {
  process.env.CARREFOUR_BRANCH_COLLECTION_IDS = "market=m-id";

  answerWith({ results: [product(50), failed] });
  const priced = await scrape();
  assert.equal(priced.status === "ok" && priced.currentPrice, "50");
  assert.equal("locations" in priced, false);

  // Not at Plaza Duarte: hidden, as before.
  answerWith({ results: [none, product(50)] });
  const gone = await scrape();
  assert.equal(gone.status === "not_found" && gone.hide, true);

  // Plaza Duarte failed: nothing is known, nothing is hidden.
  for (const body of [{ results: [failed, product(50)] }, { results: [] }, {}]) {
    answerWith(body);
    const unknown = await scrape();
    assert.equal(unknown.status === "error" && unknown.hide, false);
  }
});
