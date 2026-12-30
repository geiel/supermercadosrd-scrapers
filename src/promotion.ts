import type { PromotionEnd, ScrapePriceSuccess } from "./types.js";

// These are the retailer's claims, including stale dates. They must never
// change the price or decide whether the product is visible.
function calendarDay(day: string) {
  const time = Date.parse(day + "T00:00:00Z");
  return !day.startsWith("0000-") && Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

export function magentoEnd(
  item: { special_price?: unknown; special_to_date?: unknown },
  price: string
): PromotionEnd | undefined {
  const value = item.special_price;
  if ((typeof value !== "number" && typeof value !== "string") ||
      Number(value) !== Number(price) || typeof item.special_to_date !== "string") return;
  // CCN publishes an unzoned calendar day, commonly with a midnight suffix.
  const day = /^(\d{4}-\d\d-\d\d)(?:[ T]00:00:00)?$/.exec(item.special_to_date)?.[1];
  if (day && calendarDay(day)) return { source: "special_to_date", endsOn: day };
}

export function timestampEnd(
  source: "promotion.endDateTime" | "pricing.promotion.ends_at",
  value: unknown
): PromotionEnd | undefined {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !calendarDay(value.slice(0, 10))) return;
  const time = Date.parse(value);
  if (Number.isFinite(time)) return { source, endsAt: new Date(time).toISOString() };
}

export function bravoEnd(
  offer: { pvpArticuloTiendaOferta?: unknown; ffinArticuloTiendaOferta?: unknown } | undefined,
  price: number
): PromotionEnd | undefined {
  const time = offer?.ffinArticuloTiendaOferta;
  if (offer?.pvpArticuloTiendaOferta !== price || typeof time !== "number" ||
      !Number.isSafeInteger(time) || time < 1e12 || time >= 1e13) return;
  return { source: "ffinArticuloTiendaOferta", endsAt: new Date(time).toISOString() };
}

export function withPromotion<T extends {
  currentPrice: string | null;
  regularPrice: string | null;
}>(price: T, promotion: PromotionEnd | undefined): T & Pick<ScrapePriceSuccess, "promotion"> {
  if (!promotion || !(Number(price.currentPrice) > 0 &&
      Number(price.regularPrice) > Number(price.currentPrice))) return price;
  return { ...price, promotion };
}
