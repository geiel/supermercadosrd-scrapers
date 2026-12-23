import assert from "node:assert/strict";
import test from "node:test";

process.env.REVALIDATE_BASE_URL = "https://server.test";
const { revalidateProduct } = await import("./revalidate-product.js");

test("stops asking after 8 connection failures in a row, and any answer starts the count again", async (t) => {
  t.mock.method(console, "error", () => {});
  let calls = 0;
  let reachable = false;
  t.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    if (!reachable) {
      throw new TypeError("fetch failed");
    }
    return new Response(null, { status: 500 });
  });

  for (let id = 1; id <= 7; id += 1) {
    await revalidateProduct(id);
  }
  reachable = true;
  await revalidateProduct(8);
  assert.equal(calls, 8);

  reachable = false;
  for (let id = 9; id <= 40; id += 1) {
    await revalidateProduct(id);
  }
  assert.equal(calls, 16);
});
