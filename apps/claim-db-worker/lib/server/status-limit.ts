import { getCloudflareContext } from "@opennextjs/cloudflare";

type Limiter = "CLAIM_DB_RATE_LIMITER" | "KEEP_PAGE_RATE_LIMITER";

// OpenNext exposes bindings on the request context. The process.env fallback
// in getEnv() has a development stub and cannot protect a public lookup.
export async function checkStatusLimit(
  key: string,
  binding: Limiter = "CLAIM_DB_RATE_LIMITER"
) {
  try {
    const { env } = getCloudflareContext();
    const limiter = (env as Partial<Record<Limiter, RateLimit>>)[binding];
    if (!limiter) return "unavailable";
    const { success } = await limiter.limit({ key });
    return success ? "allowed" : "denied";
  } catch {
    return "unavailable";
  }
}
