"use client";

import { useEffect, useRef } from "react";
import { anonymousId, claimAnalyticsProperties } from "@/lib/claim-analytics";
import { analyticsProjectId } from "@/lib/claim-funnel";
import { getDistinctId } from "@/lib/analytics-client";

/** The PostHog project key and host the server-side events use. */
export type BrowserAnalyticsConfig = {
  key?: string;
  host?: string;
};

export const CLAIM_PAGE_VIEWED_CLIENT_EVENT =
  "create_db:claim_page_viewed_client";
/** The claim button was clicked, before the browser leaves for sign-in. */
export const CLAIM_BUTTON_CLICKED_EVENT = "create_db:claim_button_clicked";
/** The success page was shown in a browser after a claim. */
export const CLAIM_SUCCESS_PAGE_VIEWED_EVENT =
  "create_db:claim_success_page_viewed";

type PostHogClient = (typeof import("posthog-js"))["default"];

let client: Promise<PostHogClient | undefined> | undefined;
let clientKey: string | undefined;

/**
 * posthog-js, set up once per page with the privacy settings below.
 *
 * Privacy, as for the app's other events: no cookies and nothing new stored
 * (memory persistence, the existing localStorage id as the distinct id), no
 * person profiles, and no autocapture, pageviews, session recording, surveys
 * or feature flags.
 */
function getClient(key: string, host: string) {
  if (client && clientKey === key) {
    return client;
  }
  clientKey = key;
  client = import("posthog-js")
    .then(({ default: posthog }) => {
      const distinctId = anonymousId(getDistinctId());
      posthog.init(key, {
        api_host: host,
        persistence: "memory",
        bootstrap: { distinctID: distinctId },
        debug: false,
        ip: false,
        save_campaign_params: false,
        save_referrer: false,
        // The SDK adds URL, referrer, session and other properties after
        // capture(). Rebuild the whole envelope, including dropping $set_once.
        before_send: ({ event, properties, uuid, timestamp }) => {
          if (
            event !== CLAIM_PAGE_VIEWED_CLIENT_EVENT &&
            event !== CLAIM_BUTTON_CLICKED_EVENT &&
            event !== CLAIM_SUCCESS_PAGE_VIEWED_EVENT
          )
            return null;
          const safe = claimAnalyticsProperties(event, properties);
          if (!safe) return null;
          return {
            event,
            uuid,
            timestamp,
            properties: {
              token: key,
              distinct_id: distinctId,
              $process_person_profile: false,
              ...safe,
            },
          };
        },
        person_profiles: "never",
        autocapture: false,
        capture_pageview: false,
        capture_pageleave: false,
        capture_dead_clicks: false,
        capture_exceptions: false,
        capture_heatmaps: false,
        capture_performance: false,
        rageclick: false,
        disable_session_recording: true,
        disable_surveys: true,
        disable_product_tours: true,
        disable_conversations: true,
        disable_web_experiments: true,
        disable_external_dependency_loading: true,
        advanced_disable_flags: true,
      });
      return posthog;
    })
    .catch(() => undefined);
  return client;
}

/**
 * Sends one claim-flow event straight from the browser with posthog-js. It
 * only fires where the page's JavaScript runs, so a real browser visit can be
 * told apart from an agent or bot that fetches the page. With `beacon`, the
 * SDK requests immediate delivery with `sendBeacon`. Delivery is best effort,
 * especially if the page unloads before the import finishes. Never throws.
 */
export async function captureClientEvent(
  config: BrowserAnalyticsConfig | undefined,
  event:
    | typeof CLAIM_PAGE_VIEWED_CLIENT_EVENT
    | typeof CLAIM_SUCCESS_PAGE_VIEWED_EVENT
    | typeof CLAIM_BUTTON_CLICKED_EVENT,
  properties: Record<string, unknown>,
  options: { beacon?: boolean } = {}
): Promise<void> {
  const key = config?.key;
  const host = config?.host?.replace(/\/+$/, "");
  if (!key || !host || typeof window === "undefined") {
    return;
  }

  try {
    const safe = claimAnalyticsProperties(event, properties);
    if (!safe) return;
    const posthog = await getClient(key, host);
    if (!posthog) {
      return;
    }
    if (options.beacon) {
      posthog.capture(event, safe, {
        send_instantly: true,
        transport: "sendBeacon",
      });
    } else {
      posthog.capture(event, safe);
    }
  } catch {
    // Analytics must never break the claim flow.
  }
}

/** Effects can replay on the same mounted page. Keep the guard local so
 * another project or a genuine new mount still counts as a new view. */
export function useClaimPageView(
  config: BrowserAnalyticsConfig | undefined,
  event:
    | typeof CLAIM_PAGE_VIEWED_CLIENT_EVENT
    | typeof CLAIM_SUCCESS_PAGE_VIEWED_EVENT,
  projectID: string | null,
  state?: import("./project-status").ProjectState,
  outcome?: import("./project-status").ProjectOutcome,
  variant?: import("./claim-page-variant").ClaimPageVariant
) {
  const lastView = useRef<string | null>(null);
  const project = analyticsProjectId(projectID);
  const key = config?.key;
  const host = config?.host;
  useEffect(() => {
    if (!project || !key || !host) {
      lastView.current = null;
      return;
    }
    if (lastView.current === project) return;
    lastView.current = project;
    void captureClientEvent({ key, host }, event, { "project-id": project, "claim-state": state, "claim-outcome": outcome, "claim-page-variant": variant });
  }, [event, project, key, host, state, outcome, variant]);
}
