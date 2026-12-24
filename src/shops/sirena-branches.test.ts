import assert from "node:assert/strict";
import test from "node:test";

const {
  fetchSirenaBranches,
  parseSirenaBranches,
  selectBranchRows,
  sirenaProductsPerSimulation,
  SIRENA_MAX_SIMULATION_ITEMS,
} = await import("./sirena-branches.js");

const sellers = ["gruporamosmc01", "gruporamosmc24"];

function item(id: string, seller: string, availability: string) {
  return {
    id, seller, availability, quantity: 1,
    price: 16900, listPrice: 19900, sellingPrice: 16900, unitMultiplier: 1,
  };
}

function branch(externalId: string, available: boolean) {
  return { externalId, available, stock: null, currentPrice: "169.00", regularPrice: "199.00" };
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

test("Sirena: each branch's price, as the catalog gives it", () => {
  // Real answers of 2026-12-24, in cents, and the catalog's [Price, ListPrice].
  const cases = [
    // On sale through its price list, and through a promotion price leaves out.
    [{ price: 33500, listPrice: 43900, sellingPrice: 33500, unitMultiplier: 1 }, ["335.00", "439.00"]],
    [{ price: 210000, listPrice: 210000, sellingPrice: 168000, unitMultiplier: 1 }, ["1680.00", "2100.00"]],
    // By weight, sellingPrice is the minimum purchase's: 15 lb, 1.3 lb.
    [{ price: 8900, listPrice: 12500, sellingPrice: 133500, unitMultiplier: 15 }, ["89.00", "125.00"]],
    [{ price: 29000, listPrice: 29000, sellingPrice: 37700, unitMultiplier: 1.3 }, ["290.00", "290.00"]],
    // By weight and out of stock there is no price: unknown, not zero.
    [{ price: null, listPrice: 12500, sellingPrice: null, unitMultiplier: 15 }, [null, null]],
    // An unreadable price does not lose the availability.
    [{ price: "x", listPrice: 12500, sellingPrice: 12500, unitMultiplier: 1 }, [null, null]],
  ] as const;
  for (const [prices, expected] of cases) {
    const parsed = parseSirenaBranches(
      {
        items: [
          { ...item("1", sellers[0], "available"), ...prices },
          item("1", sellers[1], "withoutStock"),
        ],
      },
      ["1"],
      sellers
    );
    const [first, second] = parsed!.branches.get("1")!;
    assert.deepEqual([first.currentPrice, first.regularPrice], expected);
    // Its own price, whatever the other branch charges.
    assert.equal(second.currentPrice, "169.00");
  }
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
    [...selectBranchRows(rows, readAt, { now, minAgeHours: 10, maxRows })].map(
      (row) => row.productId
    );
  assert.deepEqual(pick(10), [4, 2, 1]);
  assert.deepEqual(pick(2), [4, 2]);
});
