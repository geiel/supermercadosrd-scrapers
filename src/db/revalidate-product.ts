const BASE_URL = process.env.REVALIDATE_BASE_URL || process.env.NEXT_PUBLIC_BASE_URL;
const REVALIDATION_SECRET = process.env.REVALIDATION_SECRET;
const REVALIDATE_SECRET_HEADER = "x-revalidate-secret";

// Some GitHub runners (region us-west-2 since at least 2026-12-21) cannot reach
// the server at all: every request waits out its 10 s connect timeout, which
// pushed whole jobs past their time limit. After this many failures in a row
// the run stops asking, and the pages refresh on their own within 24 h.
const MAX_CONNECTION_FAILURES = 8;
let connectionFailures = 0;

export async function revalidateProduct(productId: number) {
  if (!BASE_URL || connectionFailures >= MAX_CONNECTION_FAILURES) {
    return;
  }

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (REVALIDATION_SECRET) {
      headers.Authorization = `Bearer ${REVALIDATION_SECRET}`;
      headers[REVALIDATE_SECRET_HEADER] = REVALIDATION_SECRET;
    }

    const response = await fetch(`${BASE_URL.replace(/\/$/, "")}/api/revalidate/product`, {
      method: "POST",
      headers,
      body: JSON.stringify({ productId }),
    });

    connectionFailures = 0;
    if (!response.ok) {
      console.error(
        `[REVALIDATE] Failed to revalidate product ${productId}: ${response.status}`
      );
    }
  } catch (error) {
    console.error(`[REVALIDATE] Error revalidating product ${productId}:`, error);
    connectionFailures += 1;
    if (connectionFailures === MAX_CONNECTION_FAILURES) {
      console.error(
        `[REVALIDATE] No connection to the server after ${MAX_CONNECTION_FAILURES} tries in a row; skipping the rest of this run`
      );
    }
  }
}
