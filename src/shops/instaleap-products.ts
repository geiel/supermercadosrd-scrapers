import { PLAZA_LAMA_GRAPHQL_URL } from "../api-endpoints.js";
import { fetchWithRetry } from "../http-client.js";
import type { FetchWithRetryConfig } from "../types.js";

function rejectsEndDate(answer: unknown) {
  if (!answer || typeof answer !== "object" || !("errors" in answer)) return false;
  return Array.isArray(answer.errors) && answer.errors.some((e) =>
    e?.extensions?.code === "GRAPHQL_VALIDATION_FAILED" ||
    (typeof e?.message === "string" && /\bendDateTime\b/.test(e.message))
  );
}

/** Keep price lookups working on deployments with an older promotion schema. */
export async function fetchInstaleapProducts(
  operations: { query: string; operationName: string; variables: unknown }[],
  headers: Record<string, string>,
  config?: FetchWithRetryConfig
): Promise<unknown> {
  const send = async (body: typeof operations) => {
    const response = await fetchWithRetry(PLAZA_LAMA_GRAPHQL_URL, {
      method: "POST", body: JSON.stringify(body), headers,
    }, config);
    if (!response) return;
    const payload: unknown = await response.json().catch(() => null);
    return { status: response.status, payload };
  };
  const result = await send(operations);
  if (!result) return;
  const answers = Array.isArray(result.payload) ? result.payload : [result.payload];
  if ((result.status === 200 || result.status === 400) &&
      answers.length > 0 && answers.every(rejectsEndDate)) {
    const fallback = operations.map((operation) => ({
      ...operation, query: operation.query.replace(/\bendDateTime\b/, ""),
    }));
    return (await send(fallback))?.payload;
  }
  return result.payload;
}
