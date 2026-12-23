import { z } from "zod";
import { PRICESMART_PRODUCT_API_URL } from "../api-endpoints.js";
import { fetchWithRetry, getPricesmartHeaders } from "../http-client.js";
import {
  PREFERRED_DO_PRICESMART_LOCATION_IDS,
  PRICESMART_DO_DEFAULT_LOCATION_ID,
} from "../pricesmart-locations.js";
import { error, notFound, ok, withStock } from "../result.js";
import {
  formatAmount,
  formatUnit,
  parseProductUnit,
  parseUnit,
  type ParsedUnit,
} from "../unit-utils.js";
import type {
  FetchWithRetryConfig,
  ScrapeLocationAvailability,
  ScrapePriceInput,
  ScrapePriceResult,
} from "../types.js";

const shopId = 5;
const SOURCE_UNIT_MATCH_RATIO_THRESHOLD = 0.97;
const PRICESMART_UNIT_UPDATE_CATEGORY_PATTERNS = [
  /\bcarnes?\b/,
  /\bcerdo\b/,
  /\bres\b/,
  /\bpollo\b/,
  /\baves?\b/,
  /\bpescados?\b/,
  /\bmariscos?\b/,
  /\bseafood\b/,
  /\bbeef\b/,
  /\bpork\b/,
  /\bchicken\b/,
  /\bfish\b/,
  /\bpoultry\b/,
];

const responseSchema = z.object({
  data: z.object({
    products: z.object({
      results: z.array(
        z.object({
          masterData: z.object({
            current: z.object({
              categories: z.array(z.unknown()).optional(),
              allVariants: z.array(
                z.object({
                  attributesRaw: z.array(
                    z.object({
                      name: z.string(),
                      value: z.unknown(),
                    })
                  ),
                  // Read apart (parseClubInventory): a change here must not cost the price.
                  availability: z.unknown(),
                })
              ),
            }),
          }),
        })
      ),
    }),
  }),
});

const pricesmartPriceSchema = z.array(
  z.object({
    country: z.string(),
    club: z.string().optional(),
    value: z.string(),
  })
);

const pricesmartLocationAttributeSchema = z.array(
  z.object({
    country: z.string(),
    club: z.string().optional(),
    value: z.unknown(),
  })
);

const pricesmartInventorySchema = z.object({
  channels: z.object({
    results: z.array(
      z.object({
        channel: z.object({ key: z.string() }).nullish(),
        availability: z
          .object({
            isOnStock: z.boolean().nullish(),
            availableQuantity: z.number().nullish(),
          })
          .nullish(),
      })
    ),
  }),
});

// What PriceSmart sends for what it does not count (meat, bakery): not real units.
const PRICESMART_UNCOUNTED_STOCK = 9999;

type PricesmartClubInventory = Map<string, { inStock: boolean; units: number | null }>;

type PricesmartProductResult = z.infer<
  typeof responseSchema
>["data"]["products"]["results"][number];
type PricesmartLocationAttribute = z.infer<
  typeof pricesmartLocationAttributeSchema
>[number];

export type PricesmartLocationCandidate = {
  country: string;
  club?: string;
  currentPrice: string;
  regularPrice?: string;
  available: boolean | null;
  soldByWeight: boolean | null;
  sourceUnit: string | null;
  parsedSourceUnit: ParsedUnit | null;
};

function normalizePricesmartCategoryText(value: unknown) {
  if (typeof value !== "string") {
    return "";
  }

  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function collectPricesmartCategoryTexts(categories: unknown[]) {
  const texts: string[] = [];
  const seen = new Set<unknown>();

  const visit = (category: unknown) => {
    if (!category || seen.has(category)) {
      return;
    }

    seen.add(category);

    if (Array.isArray(category)) {
      category.forEach(visit);
      return;
    }

    if (typeof category !== "object") {
      return;
    }

    const record = category as Record<string, unknown>;
    for (const key of ["key", "name", "slug"]) {
      const normalizedText = normalizePricesmartCategoryText(record[key]);
      if (normalizedText) {
        texts.push(normalizedText);
      }
    }

    visit(record.parent);
  };

  categories.forEach(visit);
  return texts;
}

function isPricesmartUnitUpdateCategory(categories: unknown[] | undefined) {
  return collectPricesmartCategoryTexts(categories ?? []).some((text) =>
    PRICESMART_UNIT_UPDATE_CATEGORY_PATTERNS.some((pattern) =>
      pattern.test(text)
    )
  );
}

function parsePriceEntries(raw: unknown) {
  if (!raw) {
    return null;
  }

  try {
    const parsed = pricesmartPriceSchema.safeParse(JSON.parse(String(raw)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseLocationAttributes(raw: unknown) {
  if (!raw) {
    return [];
  }

  try {
    const parsed = pricesmartLocationAttributeSchema.safeParse(
      JSON.parse(String(raw))
    );
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function getAttributeValue(
  entries: PricesmartLocationAttribute[],
  country: string,
  club: string | undefined
) {
  const entry = entries.find(
    (candidate) => candidate.country === country && candidate.club === club
  );

  if (entry?.value === undefined || entry.value === null) {
    return null;
  }

  return String(entry.value);
}

function getParsedSourceUnit(weight: string | null, weightUnit: string | null) {
  const amount = Number(weight);
  if (!Number.isFinite(amount) || amount <= 0 || !weightUnit) {
    return { sourceUnit: null, parsedSourceUnit: null };
  }

  const sourceUnit = formatUnit(
    `${formatAmount(amount)} ${weightUnit.toUpperCase()}`
  );

  return {
    sourceUnit,
    parsedSourceUnit: parseUnit(sourceUnit),
  };
}

function parseBooleanAttribute(value: string | null) {
  if (value === null) {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }

  if (normalized === "false" || normalized === "0") {
    return false;
  }

  return null;
}

function buildLocationCandidates({
  productPrice,
  originalPrice,
  weightEntries,
  weightUnitEntries,
  availabilityEntries,
  soldByWeightEntries,
}: {
  productPrice: z.infer<typeof pricesmartPriceSchema>;
  originalPrice: z.infer<typeof pricesmartPriceSchema>;
  weightEntries: PricesmartLocationAttribute[];
  weightUnitEntries: PricesmartLocationAttribute[];
  availabilityEntries: PricesmartLocationAttribute[];
  soldByWeightEntries: PricesmartLocationAttribute[];
}) {
  return productPrice
    .filter((entry) => entry.country === "DO" && Number(entry.value) > 0)
    .map<PricesmartLocationCandidate>((entry) => {
      const regularPrice = originalPrice.find(
        (priceEntry) =>
          priceEntry.country === entry.country &&
          priceEntry.club === entry.club &&
          Number(priceEntry.value) > 0
      );
      const weight = getAttributeValue(weightEntries, entry.country, entry.club);
      const weightUnit = getAttributeValue(
        weightUnitEntries,
        entry.country,
        entry.club
      );
      const rawAvailability = getAttributeValue(
        availabilityEntries,
        entry.country,
        entry.club
      );
      const rawSoldByWeight = getAttributeValue(
        soldByWeightEntries,
        entry.country,
        entry.club
      );

      return {
        country: entry.country,
        club: entry.club,
        currentPrice: entry.value,
        regularPrice: regularPrice?.value,
        available: parseBooleanAttribute(rawAvailability),
        soldByWeight: parseBooleanAttribute(rawSoldByWeight),
        ...getParsedSourceUnit(weight, weightUnit),
      };
    });
}

function getLocationPreferenceRank(club: string | undefined) {
  const preferredIndex = PREFERRED_DO_PRICESMART_LOCATION_IDS.findIndex(
    (locationId) => locationId === club
  );

  if (preferredIndex >= 0) {
    return preferredIndex;
  }

  if (club === PRICESMART_DO_DEFAULT_LOCATION_ID) {
    return PREFERRED_DO_PRICESMART_LOCATION_IDS.length;
  }

  return PREFERRED_DO_PRICESMART_LOCATION_IDS.length + 1;
}

function compareLocationCandidates(
  left: PricesmartLocationCandidate,
  right: PricesmartLocationCandidate
) {
  if (left.available !== right.available) {
    if (left.available === true) return -1;
    if (right.available === true) return 1;
  }

  const leftRank = getLocationPreferenceRank(left.club);
  const rightRank = getLocationPreferenceRank(right.club);
  if (leftRank !== rightRank) {
    return leftRank - rightRank;
  }

  return (left.club ?? "").localeCompare(right.club ?? "");
}

function getPreferredLocationCandidate(candidates: PricesmartLocationCandidate[]) {
  for (const locationId of PREFERRED_DO_PRICESMART_LOCATION_IDS) {
    const preferredEntry = candidates.find(
      (entry) => entry.country === "DO" && entry.club === locationId
    );

    if (preferredEntry) {
      return preferredEntry;
    }
  }

  return candidates.find(
    (entry) =>
      entry.country === "DO" &&
      entry.club === PRICESMART_DO_DEFAULT_LOCATION_ID
  );
}

function unitsAreClose(left: ParsedUnit | null, right: ParsedUnit | null) {
  if (!left || !right || left.measurement !== right.measurement) {
    return false;
  }

  const maxBase = Math.max(left.base, right.base);
  const minBase = Math.min(left.base, right.base);

  if (!Number.isFinite(maxBase) || !Number.isFinite(minBase) || maxBase <= 0) {
    return false;
  }

  return minBase / maxBase >= SOURCE_UNIT_MATCH_RATIO_THRESHOLD;
}

function selectLocationCandidate(
  candidates: PricesmartLocationCandidate[],
  input: ScrapePriceInput
) {
  const parsedProductUnit = parseProductUnit(input);

  if (parsedProductUnit) {
    const unitMatches = candidates
      .filter((candidate) =>
        unitsAreClose(parsedProductUnit, candidate.parsedSourceUnit)
      )
      .sort(compareLocationCandidates);

    if (unitMatches.length > 0) {
      return unitMatches[0];
    }
  }

  return getPreferredLocationCandidate(candidates);
}

function getConsistentSourceUnit(candidates: PricesmartLocationCandidate[]) {
  const candidatesWithSourceUnits = candidates.filter(
    (candidate) => candidate.parsedSourceUnit
  );

  if (candidatesWithSourceUnits.length === 0) {
    return null;
  }

  const reference = candidatesWithSourceUnits[0].parsedSourceUnit;
  if (
    candidatesWithSourceUnits.some(
      (candidate) => !unitsAreClose(reference, candidate.parsedSourceUnit)
    )
  ) {
    return null;
  }

  return candidatesWithSourceUnits[0];
}

function getProductMeasurementUpdate(
  candidates: PricesmartLocationCandidate[],
  selectedCandidate: PricesmartLocationCandidate,
  input: ScrapePriceInput,
  sourceCategories: unknown[] | undefined
) {
  if (
    !isPricesmartUnitUpdateCategory(sourceCategories) ||
    selectedCandidate.soldByWeight !== true ||
    !selectedCandidate.sourceUnit ||
    !selectedCandidate.parsedSourceUnit
  ) {
    return undefined;
  }

  const parsedProductUnit = parseProductUnit(input);
  if (unitsAreClose(parsedProductUnit, selectedCandidate.parsedSourceUnit)) {
    return undefined;
  }

  const consistentSourceUnit = getConsistentSourceUnit(candidates);
  if (
    !consistentSourceUnit ||
    !unitsAreClose(
      consistentSourceUnit.parsedSourceUnit,
      selectedCandidate.parsedSourceUnit
    )
  ) {
    return undefined;
  }

  return {
    declaredUnit: selectedCandidate.parsedSourceUnit.normalizedUnit,
    declaredQuantity: String(selectedCandidate.parsedSourceUnit.amount),
    canonicalQuantity: selectedCandidate.parsedSourceUnit.base.toFixed(3),

  };
}

function getPricesmartSkuCandidates(input: ScrapePriceInput) {
  const skuCandidates: string[] = [];

  if (input.api?.trim()) {
    skuCandidates.push(input.api.trim());
  }

  const urlSku = input.url.match(/\/(\d+)\/?$/)?.[1];
  if (urlSku && !skuCandidates.includes(urlSku)) {
    skuCandidates.push(urlSku);
  }

  return skuCandidates;
}

export async function scrapePricesmartPrice(
  input: ScrapePriceInput,
  requestConfig?: FetchWithRetryConfig
): Promise<ScrapePriceResult> {
  const skuCandidates = getPricesmartSkuCandidates(input);
  if (skuCandidates.length === 0) {
    return error(shopId, "missing_api", false, true);
  }

  let result: PricesmartProductResult | null = null;

  for (const sku of skuCandidates) {
    const response = await fetchWithRetry(
      PRICESMART_PRODUCT_API_URL,
      {
        method: "POST",
        body: JSON.stringify([
          { skus: [sku] },
          { products: "getProductBySKU" },
        ]),
        headers: getPricesmartHeaders(),
      },
      requestConfig
    );

    if (!response) {
      return error(shopId, "request_failed", true, true);
    }

    const jsonResponse: unknown = await response.json().catch(() => null);
    if (!jsonResponse) {
      return error(shopId, "invalid_json", true, true);
    }

    const parsed = responseSchema.safeParse(jsonResponse);
    if (!parsed.success) {
      return error(shopId, "invalid_payload", false, true);
    }

    const currentResult = parsed.data.data.products.results[0];
    if (currentResult) {
      result = currentResult;
      break;
    }
  }

  if (!result) {
    return notFound(shopId, "product_not_found", true);
  }

  const currentProduct = result.masterData.current;
  const attributes = currentProduct.allVariants[0]?.attributesRaw ?? [];
  const unitPrice = attributes.find((attr) => attr.name === "unit_price");
  if (!unitPrice) {
    return error(shopId, "unit_price_not_found", false, true);
  }

  const productPrice = parsePriceEntries(unitPrice.value);
  if (!productPrice) {
    return error(shopId, "invalid_unit_price", false, true);
  }

  const originalPriceRaw = attributes.find(
    (attr) => attr.name === "original_price_without_saving"
  );
  const originalPrice = parsePriceEntries(originalPriceRaw?.value) ?? [];
  const weightRaw = attributes.find((attr) => attr.name === "weight");
  const weightUnitRaw = attributes.find((attr) => attr.name === "weight_uom");
  const availabilityRaw = attributes.find(
    (attr) => attr.name === "product_availability"
  );
  const soldByWeightRaw = attributes.find(
    (attr) => attr.name === "sold_by_weight"
  );

  const availabilityEntries = parseLocationAttributes(availabilityRaw?.value);
  const locationCandidates = buildLocationCandidates({
    productPrice,
    originalPrice,
    weightEntries: parseLocationAttributes(weightRaw?.value),
    weightUnitEntries: parseLocationAttributes(weightUnitRaw?.value),
    availabilityEntries,
    soldByWeightEntries: parseLocationAttributes(soldByWeightRaw?.value),
  });
  const currentPrice = selectLocationCandidate(locationCandidates, input);

  if (!currentPrice) {
    return error(shopId, "do_price_not_found", false, true);
  }

  const unitUpdate = getProductMeasurementUpdate(
    locationCandidates,
    currentPrice,
    input,
    currentProduct.categories
  );
  const productMeasurementUpdatesAllowed = isPricesmartUnitUpdateCategory(
    currentProduct.categories
  );
  const parsedInputUnit = parseProductUnit(input);
  const unitMismatch =
    productMeasurementUpdatesAllowed &&
    currentPrice.soldByWeight === true &&
    !!input.presentation?.trim() &&
    !!currentPrice.parsedSourceUnit &&
    !unitsAreClose(parsedInputUnit, currentPrice.parsedSourceUnit) &&
    !unitUpdate;

  if (unitMismatch) {
    return error(shopId, "source_unit_mismatch", false, true);
  }

  const locations = pricesmartClubLocations(
    availabilityEntries,
    locationCandidates,
    parseClubInventory(currentProduct.allVariants[0]?.availability)
  );

  return withStock(
    ok(
      shopId,
      currentPrice.currentPrice,
      currentPrice.regularPrice ?? null,
      currentPrice.club ?? null,
      undefined,
      unitUpdate,
      null
    ),
    // Out of stock online only when no club in the country has it. A listed or
    // priced club without a known stock means a partial answer: nothing is
    // known then, and the stored clubs stay.
    locations.length === 0 ||
      availabilityEntries.some(
        (entry) =>
          entry.country === "DO" &&
          entry.club &&
          entry.club !== PRICESMART_DO_DEFAULT_LOCATION_ID &&
          !locations.some((club) => club.externalId === entry.club)
      ) ||
      locationCandidates.some(
        (candidate) =>
          candidate.club &&
          candidate.club !== PRICESMART_DO_DEFAULT_LOCATION_ID &&
          !locations.some((club) => club.externalId === candidate.club)
      )
      ? {}
      : { locations, outOfStockOnline: !locations.some((club) => club.available) }
  );
}

/** Each club's inventory by its code; a club without a clear answer is left out. */
export function parseClubInventory(value: unknown): PricesmartClubInventory {
  const inventory: PricesmartClubInventory = new Map();
  const parsed = pricesmartInventorySchema.safeParse(value);
  if (!parsed.success) {
    return inventory;
  }

  for (const { channel, availability } of parsed.data.channels.results) {
    if (channel && typeof availability?.isOnStock === "boolean") {
      inventory.set(channel.key, {
        inStock: availability.isOnStock,
        units: availability.availableQuantity ?? null,
      });
    }
  }

  return inventory;
}

/**
 * Each Dominican club that lists the product, with its price when it has one;
 * "68" is the country, not a club. In stock takes both signals, as on the
 * store's own page: product_availability says the club sells it (it stays
 * "true" with nothing left), the inventory says there is some now.
 */
export function pricesmartClubLocations(
  availabilityEntries: PricesmartLocationAttribute[],
  candidates: PricesmartLocationCandidate[],
  inventory: PricesmartClubInventory
): ScrapeLocationAvailability[] {
  const clubs = new Map<string, ScrapeLocationAvailability>();
  for (const entry of availabilityEntries) {
    const club = entry.club;
    const listed = parseBooleanAttribute(
      entry.value === undefined || entry.value === null ? null : String(entry.value)
    );
    if (
      entry.country !== "DO" ||
      !club ||
      club === PRICESMART_DO_DEFAULT_LOCATION_ID ||
      listed === null ||
      clubs.has(club)
    ) {
      continue;
    }

    const stock = inventory.get(club);
    if (listed && !stock) {
      continue;
    }

    const priced = candidates.find(
      (candidate) => candidate.country === "DO" && candidate.club === club
    );
    clubs.set(club, {
      externalId: club,
      available: listed && stock?.inStock === true,
      stock:
        stock === undefined || stock.units === PRICESMART_UNCOUNTED_STOCK ? null : stock.units,
      currentPrice: priced?.currentPrice ?? null,
      regularPrice: priced?.regularPrice ?? null,
    });
  }

  return [...clubs.values()];
}
