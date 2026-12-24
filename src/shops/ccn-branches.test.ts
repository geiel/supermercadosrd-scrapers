import assert from "node:assert/strict";
import test from "node:test";

// Loading the stores asks for these; nothing here is fetched.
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

const { lastCcnBranchReadTime, parseCcnBranches, selectCcnBranchRows, silentCcnBranches } = await import("./ccn-branches.js");

const row = (sku: string, quantity: number, status = 1) => ({ sku, quantity, status });
const stock = (externalId: string, available: boolean, units: number | null) => ({
  externalId, available, stock: units, currentPrice: null, regularPrice: null,
});

test("reads each branch; one that does not list a product is left out, not out of stock", () => {
  const lookup = parseCcnBranches(
    { data: { s202: { items: [row("1", 26), row("2", 0, 0)] }, s205: { items: [row("1", 999999)] } } },
    ["1", "2", "3"],
    ["202", "205"]
  );
  assert.ok(lookup.ok);
  assert.deepEqual(lookup.branches.get("1"), [stock("202", true, 26), stock("205", true, null)]);
  assert.deepEqual(lookup.branches.get("2"), [stock("202", false, 0)]);
  assert.deepEqual(lookup.branches.get("3"), []);
});

test("an incomplete answer says nothing about any branch", () => {
  const ok = { s202: { items: [row("1", 1)] } };
  for (const payload of [
    null,
    { data: ok },
    { data: { ...ok, s205: null } },
    { data: { ...ok, s205: { items: [row("1", 1, 7)] } } },
    { data: { ...ok, s205: { items: [] } }, errors: [{ message: "x" }] },
  ]) {
    assert.deepEqual(parseCcnBranches(payload, ["1"], ["202", "205"]), { ok: false, reason: "invalid_payload" });
  }
});

test("a branch that listed no product of the whole round is silent", () => {
  const codes = ["202", "205"];
  assert.deepEqual(silentCcnBranches(codes, [[stock("202", true, 1)], []]), ["205"]);
  assert.deepEqual(silentCcnBranches(codes, [[stock("202", true, 1)], [stock("205", false, 0)]]), []);
});

test("a round reads all; later runs only repeat what it left behind", () => {
  const now = Date.parse("2026-12-24T12:30:00Z"); // due since 9:00
  const before = Date.parse("2026-12-23T18:00:00Z");
  const after = Date.parse("2026-12-24T10:40:00Z");
  const rows = [1, 2, 3, 4].map((productId) => ({ productId, hidden: productId === 4 }));
  const due = (readAt: Array<[number, number]>) =>
    [...selectCcnBranchRows(rows, new Map(readAt), now)].map((row) => row.productId);
  // Just after the migration nothing was ever read.
  assert.deepEqual(due([]), [1, 2, 3]);
  assert.deepEqual(due([[1, before], [2, before]]), [1, 2, 3]);
  // 3 is in no branch, so it has no row: it waits for the next round.
  assert.deepEqual(due([[1, after], [2, after]]), []);
  assert.deepEqual(due([[1, after], [2, before]]), [2]);
});

test("due since the last 5:00 or 13:00 in the Dominican Republic", () => {
  const at = (time: string) => new Date(lastCcnBranchReadTime(Date.parse(time))).toISOString();
  assert.equal(at("2026-12-24T10:30:00Z"), "2026-12-24T09:00:00.000Z");
  assert.equal(at("2026-12-24T17:00:00Z"), "2026-12-24T17:00:00.000Z");
  assert.equal(at("2026-12-25T08:30:00Z"), "2026-12-24T17:00:00.000Z");
});
