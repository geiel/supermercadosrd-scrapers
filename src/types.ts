import type { PurchaseTerms } from "./purchase-terms.js";

export type ShopId = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 10 | 14 | 15;

export type ShopName =
  | "sirena"
  | "nacional"
  | "jumbo"
  | "plaza_lama"
  | "pricesmart"
  | "bravo"
  | "merca_jumbo"
  | "garrido"
  | "carrefour"
  | "supermix"
  | "ole";

export type ScrapePriceInput = {
  shopId: ShopId;
  url: string;
  api?: string | null;
  locationId?: string | null;
  /** Derived from product_measurements; not a stored product field. */
  presentation?: string | null;
  /** Existing offer terms remain separate from physical package contents. */
  purchaseMode?: "unit" | "measure" | null;
  purchaseUnit?: string | null;

};

export type FetchWithRetryConfig = {
  maxRetries?: number;
  timeoutMs?: number;
  debugBodyLimitBytes?: number;
  isUrlAllowed?: (url: string) => boolean;
  onResponse?: (exchange: {
    url: string;
    status: number;
    contentType: string | null;
    body: string | null;
    truncated: boolean;
  }) => void | Promise<void>;
};

export type PromotionEnd =
  | { source: "special_to_date"; endsOn: string }
  | {
      source: "promotion.endDateTime" | "pricing.promotion.ends_at" | "ffinArticuloTiendaOferta";
      endsAt: string;
    };

export type ScrapePriceSuccess = {
  promotion?: PromotionEnd;
  /** An active discount was priced without access to its deadline field. */
  promotionEndUnknown?: true;
  status: "ok";
  shopId: ShopId;
  shopName: ShopName;
  currentPrice: string;
  regularPrice: string | null;
  locationId?: string | null;
  canonicalUrl?: string;
  productMeasurementUpdate?: {
    declaredUnit: string;
    declaredQuantity: string;
    canonicalQuantity: string;
  };

  purchaseTerms?: PurchaseTerms | null;
  /**
   * true = the store says it is out of stock online (the price still stands),
   * false = in stock, null = this store gives no signal. Left out, the stored
   * value is kept (a fallback lookup that cannot see stock).
   */
  outOfStockOnline?: boolean | null;
  /** The product at each branch, when the store lists them (Bravo, PriceSmart). */
  locations?: ScrapeLocationAvailability[];
};

export type ScrapeLocationAvailability = {
  promotion?: PromotionEnd;
  /** An active discount was priced without access to its deadline field. */
  promotionEndUnknown?: true;
  /** The store's own branch code: 1000 at Bravo, 6801 at PriceSmart. */
  externalId: string;
  /** As the store says it; Bravo also gives the units in stock. */
  available: boolean;
  stock: number | null;
  currentPrice: string | null;
  regularPrice: string | null;
};

export type ScrapePriceNotFound = {
  status: "not_found";
  shopId: ShopId;
  shopName: ShopName;
  reason: string;
  hide: boolean;
};

export type ScrapePriceError = {
  status: "error";
  shopId: ShopId;
  shopName: ShopName;
  reason: string;
  retryable: boolean;
  hide: boolean;
};

export type ScrapePriceResult =
  | ScrapePriceSuccess
  | ScrapePriceNotFound
  | ScrapePriceError;

export type ScrapeManyOptions = {
  requestConfig?: FetchWithRetryConfig;
  delayMinMs?: number;
  delayMaxMs?: number;
  onProgress?: (event: {
    round: number;
    totalRounds: number;
    processed: number;
    total: number;
  }) => void;
};

export type ScrapeProductImagesInput = {
  shopId: ShopId;
  url: string;
  api?: string | null;
};

export type ScrapeProductImagesSuccess = {
  status: "ok";
  shopId: ShopId;
  shopName: ShopName;
  images: string[];
};

export type ScrapeProductImagesNotFound = {
  status: "not_found";
  shopId: ShopId;
  shopName: ShopName;
  reason: string;
};

export type ScrapeProductImagesError = {
  status: "error";
  shopId: ShopId;
  shopName: ShopName;
  reason: string;
  retryable: boolean;
};

export type ScrapeProductImagesResult =
  | ScrapeProductImagesSuccess
  | ScrapeProductImagesNotFound
  | ScrapeProductImagesError;
