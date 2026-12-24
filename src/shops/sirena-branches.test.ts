import assert from "node:assert/strict";
import test from "node:test";

const {
  fetchSirenaBranches,
  parseSirenaBranches,
  selectSirenaBranchRows,
  sirenaProductsPerSimulation,
  SIRENA_MAX_SIMULATION_ITEMS,
} = await import("./sirena-branches.js");

const sellers = ["gruporamosmc01", "gruporamosmc24"];

function item(id: string, seller: string, availability: string) {
  return { id, seller, availability, quantity: 1, sellingPrice: 16900 };
}

function branch(externalId: string, available: boolean) {
  return { externalId, available, stock: null, currentPrice: null, regularPrice: null };
}

test("Sirena: every branch's answer, and out in Churchill is not out in the others", () => {
  const parsed = parseSirenaBranches(
    {
      items: [
        // VTEX may answer in another order.
        item("12749", "gruporamosmc24", "available"),
        item("12749", "gruporamosmc01", "withoutStock"),
      ],
    },
    ["12749"],
    sellers
  );
  assert.deepEqual(parsed?.branches.get("12749"), [
    branch("gruporamosmc01", false),
    branch("gruporamosmc24", true),
  ]);
});

test("Sirena: a product without a clear answer from every branch is left out", () => {
  const parsed = parseSirenaBranches(
    {
      items: [
        // One branch did not answer.
        item("1", "gruporamosmc01", "withoutStock"),
        // Not in stock and not out of stock either.
        item("2", "gruporamosmc01", "withoutStock"),
        item("2", "gruporamosmc24", "cannotBeDelivered"),
        item("3", "gruporamosmc01", "available"),
        item("3", "gruporamosmc24", "available"),
      ],
    },
    ["1", "2", "3"],
    sellers
  );
  assert.deepEqual([...parsed!.branches.keys()], ["3"]);
  assert.deepEqual(parsed!.unanswered.get("1"), ["gruporamosmc24=missing"]);
  assert.deepEqual(parsed!.unanswered.get("2"), ["gruporamosmc24=cannotBeDelivered"]);
  assert.equal(parseSirenaBranches({ error: "x" }, ["1"], sellers), null);
});

test("Sirena: one request asks every branch for each product, within VTEX's limit", async (t) => {
  assert.equal(sirenaProductsPerSimulation(37), 8);
  assert.ok(sirenaProductsPerSimulation(37) * 37 <= SIRENA_MAX_SIMULATION_ITEMS);
  assert.equal(sirenaProductsPerSimulation(400), 1);

  let body: { items: unknown[] } | null = null;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return Response.json({
      items: [item("1", sellers[0], "available"), item("1", sellers[1], "withoutStock")],
    });
  });
  const lookup = await fetchSirenaBranches(["1", "1"], sellers, { maxRetries: 1 });
  assert.deepEqual(body!.items, [
    { id: "1", quantity: 1, seller: "gruporamosmc01" },
    { id: "1", quantity: 1, seller: "gruporamosmc24" },
  ]);
  assert.deepEqual(lookup.ok && lookup.branches.get("1"), [
    branch("gruporamosmc01", true),
    branch("gruporamosmc24", false),
  ]);
});

test("Sirena: branches never read go first, then the oldest; recent and hidden ones wait", () => {
  const hour = 60 * 60 * 1000;
  const now = 100 * hour;
  const rows = [1, 2, 3, 4, 5].map((productId) => ({ productId, hidden: productId === 5 }));
  const readAt = new Map([
    [1, now - 11 * hour],
    [2, now - 20 * hour],
    [3, now - 2 * hour],
  ]);
  const pick = (maxRows: number) =>
    [...selectSirenaBranchRows(rows, readAt, { now, minAgeHours: 10, maxRows })].map(
      (row) => row.productId
    );
  assert.deepEqual(pick(10), [4, 2, 1]);
  assert.deepEqual(pick(2), [4, 2]);
});
