-- One version per observed price and declared deadline. An open version
-- means "last seen", never a promise that the discount is still active.
CREATE TABLE IF NOT EXISTS product_promotion_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "productId" integer NOT NULL,
  "shopId" integer NOT NULL,
  -- The retailer's location code, or '' for the online price without a branch.
  branch text NOT NULL,
  "currentPrice" numeric NOT NULL CHECK ("currentPrice" > 0),
  "regularPrice" numeric NOT NULL CHECK ("regularPrice" > "currentPrice"),
  source text NOT NULL,
  "endsOn" date,
  "endsAt" timestamptz,
  "firstSeenAt" timestamptz NOT NULL,
  "lastSeenAt" timestamptz NOT NULL,
  "supersededAt" timestamptz,
  CHECK (num_nonnulls("endsOn", "endsAt") = 1),
  CHECK ("firstSeenAt" <= "lastSeenAt" AND "lastSeenAt" <= "supersededAt")
);

CREATE UNIQUE INDEX IF NOT EXISTS product_promotion_latest
  ON product_promotion_history ("shopId", "productId", branch)
  WHERE "supersededAt" IS NULL;

CREATE INDEX IF NOT EXISTS product_promotion_lookup
  ON product_promotion_history ("productId", "shopId", "firstSeenAt");

-- Even a response without a deadline must supersede older in-flight reads.
-- An empty scope covers the entire offer. Partial reads only advance the
-- corresponding branch's watermark.
CREATE TABLE IF NOT EXISTS product_promotion_observations (
  "shopId" integer NOT NULL,
  "productId" integer NOT NULL,
  scope text NOT NULL,
  "observedAt" timestamptz NOT NULL,
  PRIMARY KEY ("shopId", "productId", scope)
);
