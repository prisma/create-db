import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Env } from "@/lib/env";

// OpenNext exposes bindings on the request context. The process.env fallback
// in getEnv() has a development stub and cannot protect a public lookup.
export async function checkStatusLimit(key: string) {
  try {
    const { env } = getCloudflareContext();
    const limiter = (env as Partial<Env>).CLAIM_DB_RATE_LIMITER;
    if (!limiter) return "unavailable";
    const { success } = await limiter.limit({ key });
    return success ? "allowed" : "denied";
  } catch {
    return "unavailable";
  }
}
