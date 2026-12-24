import { z } from "zod";
import {
  fetchWithRetryDetailed,
  getJumboHeaders,
  getNacionalHeaders,
} from "../http-client.js";
import type { FetchWithRetryConfig, ScrapeLocationAvailability } from "../types.js";
import { JUMBO_GRAPHQL_URL, resolveJumboStoreCode } from "./jumbo-shared.js";
import { NACIONAL_GRAPHQL_STORE_CODE, NACIONAL_GRAPHQL_URL } from "./nacional.js";

// Nacional's and Jumbo's branches. Their Magento InventorySources only lists
// the online source, but SourceItems answers for each branch's code, so the
// codes are the active rows of shop_locations: the ones whose name the stores
// publish. Nacional has 16 more codes without a known name, 15 of them with a
// third of the products missing (checked 2026-12-23): they are not read.
//
// Sales are taken off the stock overnight (checked 2026-12-23/24): by day the
// figures are the previous closing's plus deliveries. So the branches are read
// once after the closing and once more after midday, not on every run.
//
// They say nothing about «agotado online», which is the online warehouse's:
// 75 of 100 Nacional offers out of stock online were in some branch.
export const CCN_BRANCH_READ_HOURS_UTC = [9, 17]; // 5:00 and 13:00 in the Dominican Republic

/** Magento takes at most 10 aliases a query. */
export const CCN_MAX_BRANCHES_PER_REQUEST = 10;
export const CCN_PRODUCTS_PER_BRANCH_REQUEST = 100;

// The stock Magento shows for a product nobody counts.
const UNCOUNTED_STOCK = 999_999;

const CCN_BRANCH_STORES = {
  2: {
    url: NACIONAL_GRAPHQL_URL,
    storeCode: () => NACIONAL_GRAPHQL_STORE_CODE,
    headers: () => ({
      Referer: "https://supermercadosnacional.com/",
      "User-Agent": getNacionalHeaders()["User-Agent"],
    }),
  },
  3: {
    url: JUMBO_GRAPHQL_URL,
    storeCode: resolveJumboStoreCode,
    headers: () => ({
      ...getJumboHeaders(),
      Origin: "https://jumbo.com.do",
      Referer: "https://jumbo.com.do/",
    }),
  },
} as const;

export type CcnBranchShopId = keyof typeof CCN_BRANCH_STORES;

export function isCcnBranchShop(shopId: number): shopId is CcnBranchShopId {
  return shopId in CCN_BRANCH_STORES;
}

/** The last time the branches were due to be read. */
export function lastCcnBranchReadTime(now: number) {
  const day = new Date(now);
  const times = [-1, 0].flatMap((offset) =>
    CCN_BRANCH_READ_HOURS_UTC.map((hour) =>
      Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + offset, hour)
    )
  );
  return Math.max(...times.filter((time) => time <= now));
}

const responseSchema = z.object({
  errors: z.array(z.unknown()).nullish(),
  data: z.record(
    z.object({
      items: z.array(
        z.object({
          sku: z.string(),
          quantity: z.number().nullish(),
          // 1 in stock, 0 out; anything else voids the answer.
          status: z.union([z.literal(0), z.literal(1)]),
        })
      ),
    })
  ),
});

export type CcnBranchLookup =
  | {
      ok: true;
      /** By SKU. A branch that does not list the product is left out: unknown, not out of stock. */
      branches: Map<string, ScrapeLocationAvailability[]>;
      unanswered: Map<string, string[]>;
    }
  | { ok: false; reason: string };

export function parseCcnBranches(
  payload: unknown,
  skus: readonly string[],
  codes: readonly string[]
): CcnBranchLookup {
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success || (parsed.data.errors?.length ?? 0) > 0) {
    return { ok: false, reason: "invalid_payload" };
  }

  const branches = new Map<string, ScrapeLocationAvailability[]>(skus.map((sku) => [sku, []]));
  for (const code of codes) {
    const items = parsed.data.data[`s${code}`]?.items;
    if (!items) {
      return { ok: false, reason: "invalid_payload" };
    }
    for (const item of items) {
      const quantity = item.quantity ?? null;
      branches.get(item.sku)?.push({
        externalId: code,
        available: item.status === 1,
        stock: quantity !== null && quantity >= UNCOUNTED_STOCK ? null : quantity,
        currentPrice: null,
        regularPrice: null,
      });
    }
  }
  return { ok: true, branches, unanswered: new Map() };
}

/**
 * The branches that listed none of the products read. Taken as they come, a
 * branch that stops answering would erase its rows.
 */
export function silentCcnBranches(
  codes: readonly string[],
  read: ReadonlyArray<readonly ScrapeLocationAvailability[]>
): string[] {
  const heard = new Set(read.flatMap((locations) => locations.map((location) => location.externalId)));
  return codes.filter((code) => !heard.has(code));
}

/**
 * The rows whose branches are read this run. A round (all of them) is due when
 * none was read since the last read time. Later runs only repeat the ones it
 * left behind: a product no branch lists leaves no row, so it always looks
 * never read, and asking for those alone would find every branch silent.
 */
export function selectCcnBranchRows<T extends { productId: number; hidden: boolean | null }>(
  rows: readonly T[],
  readAt: ReadonlyMap<number, number>,
  now: number
): Set<T> {
  const due = lastCcnBranchReadTime(now);
  let roundDue = true;
  for (const time of readAt.values()) {
    if (time >= due) roundDue = false;
  }
  return new Set(
    rows.filter((row) => {
      if (row.hidden) return false;
      const time = readAt.get(row.productId);
      return time === undefined ? roundDue : time < due;
    })
  );
}

export async function fetchCcnBranches(
  shopId: CcnBranchShopId,
  skus: readonly string[],
  codes: readonly string[],
  requestConfig?: FetchWithRetryConfig
): Promise<CcnBranchLookup> {
  const store = CCN_BRANCH_STORES[shopId];
  const asked = [...new Set(skus)];
  const fields = codes.map(
    (code) =>
      `s${code}: SourceItems(source_code: "${code}", skus: $skus, pageSize: $pageSize) { items { sku quantity status } }`
  );
  const { response, failureReason } = await fetchWithRetryDetailed(
    store.url,
    {
      method: "POST",
      headers: {
        ...store.headers(),
        Accept: "application/json",
        "Content-Type": "application/json",
        store: store.storeCode(),
      },
      body: JSON.stringify({
        query: `query CcnBranches($skus: [String!]!, $pageSize: Int!) {\n  ${fields.join("\n  ")}\n}`,
        variables: { skus: asked, pageSize: asked.length },
      }),
    },
    requestConfig
  );

  if (!response) return { ok: false, reason: failureReason };
  if (!response.ok) return { ok: false, reason: `http_${response.status}` };
  return parseCcnBranches(await response.json().catch(() => null), asked, codes);
}
