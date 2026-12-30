import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PgDialect } from "drizzle-orm/pg-core";
import { error, notFound, ok } from "../result.js";
import type { ScrapePriceResult } from "../types.js";
import { lockPromotionOffers, promotionHistoryQuery, promotionSnapshot, savePromotionChunk, type PromotionSnapshot } from "./promotion-history.js";
import type { ShopPriceRow } from "./scrape-write-plan.js";

function snapshot(result: ScrapePriceResult) {
  const row = { productId: 1, shopId: result.shopId, url: "url", api: null } as ShopPriceRow;
  return promotionSnapshot([row, result]);
}

test("a failed request without a hide and unsupported shops leave history alone", () => {
  assert.equal(snapshot(error(3, "timeout")), undefined);
  assert.equal(snapshot(ok(1, "5", "10")), undefined);
});

test("promotion history tracks extensions independently of price and branch stock", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const migration = await readFile(new URL("../../migrations/20261230_capture_promotion_ends.sql", import.meta.url), "utf8");
  await db.exec(migration);
  await db.exec(migration);
  await db.exec(`
    CREATE TABLE products_shops_prices (
      "productId" int, "shopId" int, url text, api text, hidden boolean,
      "currentPrice" numeric, "regularPrice" numeric, "locationId" text
    );
    INSERT INTO products_shops_prices VALUES
      (1, 3, 'url', null, false, 75, 100, null),
      (1, 8, 'url', null, false, 75, 100, 'GAD')
  `);
  const write = (day: number, ...items: PromotionSnapshot[]) => {
    return db.transaction(async (tx) => {
      const history = promotionHistoryQuery(items, new Date(Date.UTC(2026, 11, day)));
      for (const query of [lockPromotionOffers(items), history]) {
        const { sql, params } = new PgDialect().sqlToQuery(query);
        await tx.query(sql, params);
      }
    });
  };
  const history = async () => (await db.query<{ branch: string; first: number; closed: number | null }>(`
    SELECT branch, coalesce("endsOn", ("endsAt" AT TIME ZONE 'UTC')::date)::text AS deadline,
      extract(day FROM "firstSeenAt")::int AS first, extract(day FROM "lastSeenAt")::int AS last,
      extract(day FROM "supersededAt")::int AS closed
    FROM product_promotion_history ORDER BY branch, id
  `)).rows;
  const jumbo = (endsOn: string) => snapshot({
    ...ok(3, "75", "100"),
    promotion: { source: "special_to_date", endsOn },
    locations: [{ externalId: "stock", available: true, stock: 5, currentPrice: null, regularPrice: null }],
  })!;
  const garrido = ok(8, "75", "100", "GAD");
  const both = snapshot({
    ...garrido,
    locations: ["GAD", "GLA"].map((externalId, i) => ({
      externalId, currentPrice: String(75 + i), regularPrice: "100", available: true, stock: null,
      promotion: { source: "promotion.endDateTime", endsAt: `2026-12-2${i}T23:00:00Z` },
    })),
  })!;
  const original = jumbo("2026-12-24");
  const extended = jumbo("2026-12-31");
  await write(2, snapshot(ok(3, "75", "100"))!);
  await write(1, original);
  assert.deepEqual(await history(), []); // newer undated read arrived first
  await db.exec("TRUNCATE product_promotion_observations");
  await write(1, original, both);
  await write(2, original, both);
  await write(3, snapshot({ ...garrido, promotionEndUnknown: true })!);
  assert.deepEqual((await history()).map((r) => r.closed), [null, null, null]);
  await write(3, extended, snapshot(garrido)!); // partial, only GAD answered
  await write(4, { ...original, api: "relinked" });
  await write(5, snapshot(ok(3, "90", "100"))!); // stale price
  await write(2, original); // delayed batch
  assert.deepEqual(await history(), [
    { branch: "", deadline: "2026-12-24", first: 1, last: 2, closed: 3 },
    { branch: "", deadline: "2026-12-31", first: 3, last: 3, closed: null },
    { branch: "GAD", deadline: "2026-12-20", first: 1, last: 2, closed: 3 },
    { branch: "GLA", deadline: "2026-12-21", first: 1, last: 2, closed: null },
  ]);
  await db.exec('UPDATE products_shops_prices SET hidden = true WHERE "shopId" = 8');
  await write(6, snapshot(ok(3, "75", "100"))!, snapshot(notFound(8, "missing"))!);
  await write(5, original); // a late response cannot reopen a closed version
  assert.deepEqual((await history()).map((r) => r.closed), [3, 6, 3, 6]);

  // A delayed complete answer can still extend GLA after a newer partial
  // read of GAD. It must neither reopen GAD nor retire a newer GAD offer.
  await db.exec('UPDATE products_shops_prices SET hidden = false WHERE "shopId" = 8');
  await write(7, both);
  await write(9, snapshot(garrido)!);
  assert.ok("currentPrice" in both);
  const changed = { ...both, prices: both.prices.map((p) => ({
    ...p, endsAt: "2026-12-29T23:00:00Z",
  })) };
  await write(8, changed);
  await write(5, snapshot(garrido)!);
  const active = async () => (await history()).filter((r) => r.closed === null);
  assert.deepEqual(await active(), [
    { branch: "GLA", deadline: "2026-12-29", first: 8, last: 8, closed: null },
  ]);
  await write(11, snapshot({ ...garrido, promotion: {
    source: "promotion.endDateTime", endsAt: "2026-12-31T23:00:00Z",
  } })!);
  await write(10, both);
  assert.deepEqual(await active(), [
    { branch: "GAD", deadline: "2026-12-31", first: 11, last: 11, closed: null },
    { branch: "GLA", deadline: "2026-12-21", first: 10, last: 10, closed: null },
  ]);
  await write(12, both);
  await write(11, snapshot(garrido)!);
  assert.deepEqual((await active()).map((r) => r.branch), ["GAD", "GLA"]);

  await db.exec('UPDATE products_shops_prices SET "currentPrice" = 80 WHERE "shopId" = 8');
  await write(15, snapshot({ ...garrido, currentPrice: "80", promotion: {
    source: "promotion.endDateTime", endsAt: "2026-12-30T23:00:00Z",
  } })!);
  await write(14, { ...changed, api: "other" }); // a relink still blocks the whole response
  assert.equal((await active())[1]?.first, 10);
  await write(14, snapshot(ok(8, "76", "100", "GLA"))!); // mismatched partial is not evidence
  assert.equal((await active())[1]?.first, 10);
  await write(13, changed); // quotes 75 for GAD, extends GLA
  assert.deepEqual(await active(), [
    { branch: "GAD", deadline: "2026-12-30", first: 15, last: 15, closed: null },
    { branch: "GLA", deadline: "2026-12-29", first: 13, last: 13, closed: null },
  ]);
});

test("optional history retries transient errors and reports missing schema without failing the job", async () => {
  const rows = [snapshot(ok(3, "75", "100"))!];
  const warnings: string[] = [];
  let calls = 0;
  await savePromotionChunk(rows, async () => {
    if (++calls === 1) throw { cause: { code: "40P01" } };
  }, (warning) => warnings.push(warning));
  assert.equal(calls, 2);
  assert.equal(warnings.length, 0);
  await savePromotionChunk(rows, async () => {
    throw { cause: { code: "42P01" } };
  }, (warning) => warnings.push(warning));
  assert.match(warnings[0], /PROMOTION.*shops=3 count=1 attempts=1 code=42P01/);
});
