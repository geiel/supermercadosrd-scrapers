import { z } from "zod";
import { fetchWithRetryDetailed, getSirenaHeaders } from "../http-client.js";
import type { FetchWithRetryConfig, ScrapeLocationAvailability } from "../types.js";

// Each Sirena branch is its own VTEX seller (gruporamosmc02 = Bartolomé Colón);
// shop_locations keeps that seller as the branch code. The catalog only tells
// about the online seller, whose stock is the Churchill branch's: checked
// 2026-12-23, 137 of 150 offers it had as unavailable were available in
// another branch. The checkout simulation answers for any seller.
//
// The same answer brings each branch's price. On 2026-12-23 it was the same in
// every branch (0 differences in 534 products); it is kept to see if that ever
// changes. The units are left out: VTEX caps them at 50.
const SIRENA_SIMULATION_URL =
  "https://www.sirena.do/api/checkout/pub/orderForms/simulation?sc=1";

// VTEX drops, without an error, the items past 300 (cartMaxProductCountReached).
export const SIRENA_MAX_SIMULATION_ITEMS = 300;

const simulationSchema = z.object({
  items: z.array(
    z.object({
      id: z.union([z.string(), z.number()]),
      seller: z.string(),
      availability: z.string().nullish(),
      // In cents. price and listPrice are per pound for what is sold by weight.
      // An odd one is no price; the availability still counts.
      price: z.number().nullish().catch(null),
      listPrice: z.number().nullish().catch(null),
      sellingPrice: z.number().nullish().catch(null),
      unitMultiplier: z.number().nullish().catch(null),
    })
  ),
});

type SimulationItem = z.infer<typeof simulationSchema>["items"][number];

/**
 * The branch's prices as the catalog gives them. sellingPrice has the
 * promotions that price leaves out, but it is for the whole minimum purchase
 * (1.3 lb). A weighed product out of stock comes without a price: unknown.
 */
function branchPrices(item: SimulationItem) {
  const { price, listPrice, sellingPrice } = item;
  const multiplier = item.unitMultiplier || 1;
  if (!price || !sellingPrice) {
    return { currentPrice: null, regularPrice: null };
  }
  // Within the rounding of that total there is no promotion: price is exact.
  const current =
    Math.abs(sellingPrice - price * multiplier) <= 1 ? price : sellingPrice / multiplier;
  return {
    currentPrice: (current / 100).toFixed(2),
    regularPrice: ((listPrice || current) / 100).toFixed(2),
  };
}

export type SirenaBranchLookup =
  | {
      ok: true;
      /** By SKU; a SKU without a clear answer from every branch is left out. */
      branches: Map<string, ScrapeLocationAvailability[]>;
      /** The left-out SKUs, with «branch=status» for each unclear answer. */
      unanswered: Map<string, string[]>;
    }
  | { ok: false; reason: string };

/** How many products fit in one simulation that asks every branch. */
export function sirenaProductsPerSimulation(branchCount: number) {
  return Math.max(1, Math.floor(SIRENA_MAX_SIMULATION_ITEMS / branchCount));
}

export function parseSirenaBranches(
  payload: unknown,
  skuIds: readonly string[],
  sellers: readonly string[]
): Pick<Extract<SirenaBranchLookup, { ok: true }>, "branches" | "unanswered"> | null {
  const parsed = simulationSchema.safeParse(payload);
  if (!parsed.success) {
    return null;
  }

  const answers = new Map(
    parsed.data.items.map((item) => [`${item.id}:${item.seller}`, item])
  );
  const branches = new Map<string, ScrapeLocationAvailability[]>();
  const unanswered = new Map<string, string[]>();
  for (const skuId of skuIds) {
    const unclear: string[] = [];
    const locations = sellers.flatMap((seller) => {
      const item = answers.get(`${skuId}:${seller}`);
      const answer = item?.availability;
      // Any other status, or no item (VTEX leaves out an unknown seller), is
      // not «out of stock».
      if (!item || (answer !== "available" && answer !== "withoutStock")) {
        unclear.push(`${seller}=${answer ?? "missing"}`);
        return [];
      }
      return [
        {
          externalId: seller,
          available: answer === "available",
          stock: null,
          ...branchPrices(item),
        },
      ];
    });
    if (unclear.length === 0) {
      branches.set(skuId, locations);
    } else {
      unanswered.set(skuId, unclear);
    }
  }

  return { branches, unanswered };
}

export async function fetchSirenaBranches(
  skuIds: readonly string[],
  sellers: readonly string[],
  requestConfig?: FetchWithRetryConfig
): Promise<SirenaBranchLookup> {
  const { response, failureReason } = await fetchWithRetryDetailed(
    SIRENA_SIMULATION_URL,
    {
      method: "POST",
      headers: { ...getSirenaHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({
        // Two offers can share a SKU; asked twice, a branch with one unit
        // would answer that the second is out of stock.
        items: [...new Set(skuIds)].flatMap((id) =>
          sellers.map((seller) => ({ id, quantity: 1, seller }))
        ),
        country: "DOM",
      }),
    },
    requestConfig
  );

  if (!response) {
    return { ok: false, reason: failureReason };
  }

  if (!response.ok) {
    return { ok: false, reason: `http_${response.status}` };
  }

  const parsed = parseSirenaBranches(
    await response.json().catch(() => null),
    skuIds,
    sellers
  );
  return parsed ? { ok: true, ...parsed } : { ok: false, reason: "invalid_payload" };
}

/**
 * The rows whose branches are read this run: the ones never read first, then
 * the oldest. Hidden rows are left out; one that comes back is read anyway.
 */
export function selectBranchRows<
  T extends { productId: number; hidden: boolean | null },
>(
  rows: readonly T[],
  readAt: ReadonlyMap<number, number>,
  options: { now: number; minAgeHours: number; maxRows: number }
): Set<T> {
  const age = (row: T) => readAt.get(row.productId) ?? 0;
  const newestDue = options.now - options.minAgeHours * 60 * 60 * 1000;
  return new Set(
    rows
      .filter((row) => !row.hidden && age(row) <= newestDue)
      .sort((left, right) => age(left) - age(right))
      .slice(0, options.maxRows)
  );
}
