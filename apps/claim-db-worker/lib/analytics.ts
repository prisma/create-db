import { getCloudflareContext } from "@opennextjs/cloudflare";
import { claimAnalyticsProperties } from "@/lib/claim-analytics";
import { getEnv } from "@/lib/env";

type AnalyticsProperties = Record<string, unknown>;

/** A fresh queue per request. Capture the step time now, even if an earlier
 * send is still running. Never put network delivery on the sign-in path. */
export function createClaimEventQueue() {
  let pending = Promise.resolve();
  return (
    event: `create_db:claim_${string}`,
    properties: AnalyticsProperties
  ) => {
    const timestamp = new Date().toISOString();
    pending = pending
      .then(() => sendAnalyticsEvent(event, properties, timestamp))
      .catch(() => {
        // A failed delivery must not suppress the next step.
      });
    try {
      getCloudflareContext().ctx.waitUntil(pending);
    } catch {
      // Outside a Worker (e.g. next dev), the same promise runs best effort.
    }
  };
}

export async function sendAnalyticsEvent(
  event: string,
  properties: AnalyticsProperties = {},
  timestamp = new Date().toISOString()
): Promise<void> {
  if (!event.startsWith("create_db:")) return;
  if (event.startsWith("create_db:claim_")) {
    const safe = claimAnalyticsProperties(event, properties);
    if (!safe) return;
    properties = safe;
  }

  const env = getEnv();
  const host = env.POSTHOG_PROXY_HOST?.replace(/\/+$/, "");
  const key = env.POSTHOG_API_KEY;
  if (!host || !key) return;

  const { distinct_id, ...rest } = properties;
  const projectId =
    typeof rest["project-id"] === "string" ? rest["project-id"] : undefined;
  const payload = {
    api_key: key,
    event,
    distinct_id:
      typeof distinct_id === "string" && distinct_id
        ? distinct_id
        : projectId
          ? `project:${projectId}`
          : "claim-db-worker",
    properties: { ...rest, $process_person_profile: false },
    timestamp,
  };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve();
      }, 2000);
    });
    const response = await Promise.race([
      fetch(`${host}/e`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }),
      deadline,
    ]);
    if (!response?.ok) console.error("Analytics delivery failed");
  } catch {
    // Transport errors and status text can contain request data.
    console.error("Analytics delivery failed");
  } finally {
    clearTimeout(timer);
  }
}
