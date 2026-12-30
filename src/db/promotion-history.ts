import { sql } from "drizzle-orm";
import type { ScrapeLocationAvailability } from "../types.js";
import { normalizeUrlForComparison, type ScrapeWriteEntry } from "./scrape-write-plan.js";

const shops = new Set([2, 3, 4, 6, 7, 8, 14]);

type Price = Pick<ScrapeLocationAvailability, "promotion" | "currentPrice" | "regularPrice">;

function datedPrice(branch: string, { currentPrice, regularPrice, promotion }: Price) {
  if (!promotion || !(Number(currentPrice) > 0 && Number(regularPrice) > Number(currentPrice))) {
    return [];
  }
  return [{ branch, currentPrice, regularPrice, ...promotion }];
}

export function promotionSnapshot([row, result]: ScrapeWriteEntry) {
  if (!shops.has(row.shopId) || row.shopId !== result.shopId) return;
  const key = { productId: row.productId, shopId: row.shopId, api: row.api, url: row.url };
  if (result.status !== "ok") {
    if (!result.hide) return;
    return { ...key, hidden: true, complete: true, prices: [] };
  }

  const canonical = result.canonicalUrl?.trim();
  const branch = result.locationId ?? "";
  // CCN's location rows describe stock only. Their advertised discount
  // belongs to the online price. Bravo and Garrido quote each branch.
  const byBranch = row.shopId === 6 || row.shopId === 8;
  const locations = byBranch ? result.locations : undefined;
  const prices = locations
    ? [...new Map(locations.map((l) => [l.externalId, l])).values()]
        .flatMap((l) => datedPrice(l.externalId, l))
    : datedPrice(branch, result);

  return {
    ...key,
    url: canonical && normalizeUrlForComparison(canonical) !== normalizeUrlForComparison(row.url)
      ? canonical : row.url,
    hidden: false,
    currentPrice: result.currentPrice,
    regularPrice: result.regularPrice,
    locationId: result.locationId ?? null,
    complete: !byBranch || locations !== undefined,
    prices,
  };
}

export type PromotionSnapshot = NonNullable<ReturnType<typeof promotionSnapshot>>;

// In READ COMMITTED, a statement that waits for a concurrent writer keeps
// its old snapshot. Lock first, then read history in a fresh statement.
export function lockPromotionOffers(rows: PromotionSnapshot[]) {
  const keys = rows.map(({ shopId, productId }) => ({ shopId, productId }));
  return sql`
    SELECT p."productId"
    FROM products_shops_prices p
    JOIN jsonb_to_recordset(${JSON.stringify(keys)}::jsonb)
      AS k("productId" int, "shopId" int) USING ("productId", "shopId")
    ORDER BY p."shopId", p."productId" FOR UPDATE OF p
  `;
}

// The price has already committed. Never stop the remaining price jobs
// for a failure of this secondary history, or log the query's payload.
export async function savePromotionChunk(
  rows: PromotionSnapshot[],
  save: () => Promise<void>,
  warn: (message: string) => void = console.warn
) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await save();
      return;
    } catch (error) {
      const failure = error as { cause?: { code?: string }; code?: string } | null;
      const code = failure?.cause?.code ?? failure?.code ?? "unknown";
      if (attempt === 1 && /^(08|40|55P03|57P0|ETIMEDOUT|ECONN)/.test(code)) continue;
      const shops = [...new Set(rows.map((row) => row.shopId))].join(",");
      warn(`[PROMOTION] failed shops=${shops} count=${rows.length} attempts=${attempt} code=${code}`);
      return;
    }
  }
}

// Recheck the saved offer after the usual price writes, including a Bravo
// relink. Only a complete response can retire a different branch's evidence.
// The dependency on refreshed makes a replacement close before it is inserted.
export function promotionHistoryQuery(snapshots: PromotionSnapshot[], observedAt: Date) {
  return sql`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(snapshots)}::jsonb) AS i(
        "productId" int, "shopId" int, api text, url text, hidden boolean,
        "currentPrice" numeric, "regularPrice" numeric, "locationId" text,
        complete boolean, prices jsonb
      )
    ), matched AS MATERIALIZED (
      SELECT i.*, ${observedAt.toISOString()}::timestamptz AS seen
      FROM incoming i JOIN products_shops_prices p USING ("productId", "shopId")
      WHERE p.url = i.url AND p.api IS NOT DISTINCT FROM i.api
        AND coalesce(p.hidden, false) = i.hidden
        AND (i.hidden OR (p."currentPrice" = i."currentPrice"
          AND p."regularPrice" IS NOT DISTINCT FROM i."regularPrice"
          AND p."locationId" IS NOT DISTINCT FROM i."locationId"))
    ), dated AS (
      SELECT m."productId", m."shopId", m.seen, d.*
      FROM matched m CROSS JOIN LATERAL jsonb_to_recordset(m.prices) AS d(
        branch text, "currentPrice" numeric, "regularPrice" numeric,
        source text, "endsOn" date, "endsAt" timestamptz
      )
    ), previous AS (
      SELECT h.id, m.seen,
        (h."currentPrice", h."regularPrice", h.source, h."endsOn", h."endsAt")
          IS NOT DISTINCT FROM
        (d."currentPrice", d."regularPrice", d.source, d."endsOn", d."endsAt") AS unchanged
      FROM matched m JOIN product_promotion_history h USING ("productId", "shopId")
      LEFT JOIN dated d ON d."productId" = h."productId" AND d."shopId" = h."shopId"
        AND d.branch = h.branch
      WHERE h."supersededAt" IS NULL AND (m.complete OR h.branch = m."locationId")
        AND h."lastSeenAt" <= m.seen
    ), refreshed AS (
      UPDATE product_promotion_history h
      SET "lastSeenAt" = CASE WHEN p.unchanged THEN p.seen ELSE h."lastSeenAt" END,
          "supersededAt" = CASE WHEN NOT p.unchanged THEN p.seen END
      FROM previous p WHERE h.id = p.id
      RETURNING h."productId", h."shopId", h.branch, h."supersededAt"
    )
    INSERT INTO product_promotion_history
      ("productId", "shopId", branch, "currentPrice", "regularPrice", source,
       "endsOn", "endsAt", "firstSeenAt", "lastSeenAt")
    SELECT d."productId", d."shopId", d.branch, d."currentPrice", d."regularPrice",
           d.source, d."endsOn", d."endsAt", d.seen, d.seen
    FROM dated d LEFT JOIN refreshed r USING ("productId", "shopId", branch)
    WHERE (r."productId" IS NULL OR r."supersededAt" IS NOT NULL)
      AND NOT EXISTS (
        SELECT 1 FROM product_promotion_history h
        WHERE h."productId" = d."productId" AND h."shopId" = d."shopId"
          AND h.branch = d.branch AND h."supersededAt" > d.seen
      )
    ON CONFLICT ("shopId", "productId", branch) WHERE "supersededAt" IS NULL DO NOTHING
  `;
}
