import type { NextFetchEvent, NextRequest } from "next/server";
import { sendAnalyticsEvent } from "@/lib/analytics";
import { clientFamily } from "@/lib/client-family";

/** Sent by the middleware only: /api/analytics refuses this name. The PostHog
 * project key is public (the claim page gives it to the browser), so this does
 * not stop an event sent straight to PostHog. Read the count as requests the
 * Worker received only as far as you trust that nobody forged one. */
export const AGENT_GUIDE_FETCHED_EVENT = "create_db:agent_guide_fetched";

export const AGENT_GUIDE_PATHS = ["/llms.txt", "/SKILL.md"] as const;

/** Count one GET of an agent guide. Both routes are static: Next gives their
 * handlers no request headers, and with a cache in front it would not run them
 * at all. The middleware runs for every request and calls this on the way
 * through.
 *
 * The event holds the path and a client family from a fixed list. It has no
 * User-Agent, IP address, cookie, query string or per-visitor id. Delivery runs
 * after the response and a failure is dropped: this never throws. */
export function recordAgentGuideFetch(
  request: NextRequest,
  event?: Pick<NextFetchEvent, "waitUntil">
): void {
  try {
    if (request.method !== "GET") return;
    const path = AGENT_GUIDE_PATHS.find(
      (guide) => guide === request.nextUrl.pathname
    );
    if (!path) return;

    const delivery = sendAnalyticsEvent(AGENT_GUIDE_FETCHED_EVENT, {
      path,
      "client-family": clientFamily(request.headers.get("user-agent")),
      // One id for every fetch: the event counts requests, not visitors.
      distinct_id: "agent-guide",
      // The sender is this Worker, so a location would be Cloudflare's.
      $geoip_disable: true,
    }).catch(() => {
      // A lost event is not worth an unhandled rejection.
    });
    // Without an event (a direct call outside Next), delivery is best effort.
    event?.waitUntil(delivery);
  } catch {
    // Counting must never change what the route returns.
  }
}
