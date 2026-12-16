"use client";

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
      posthog.init(key, {
        api_host: host,
        persistence: "memory",
        bootstrap: { distinctID: getDistinctId() },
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
 * event is sent at once with `sendBeacon`, so it survives the browser leaving
 * the page right after. Never throws.
 */
export async function captureClientEvent(
  config: BrowserAnalyticsConfig | undefined,
  event: string,
  properties: Record<string, unknown>,
  options: { beacon?: boolean } = {}
): Promise<void> {
  const key = config?.key;
  const host = config?.host?.replace(/\/+$/, "");
  if (!key || !host || typeof window === "undefined") {
    return;
  }

  try {
    const posthog = await getClient(key, host);
    if (!posthog) {
      return;
    }
    if (options.beacon) {
      posthog.capture(event, properties, {
        send_instantly: true,
        transport: "sendBeacon",
      });
    } else {
      posthog.capture(event, properties);
    }
  } catch {
    // Analytics must never break the claim flow.
  }
}

/** `create_db:claim_page_viewed_client`, once per claim page view. */
export function captureClaimPageViewedClient(
  config: BrowserAnalyticsConfig | undefined,
  projectID: string
): Promise<void> {
  return captureClientEvent(config, CLAIM_PAGE_VIEWED_CLIENT_EVENT, {
    "project-id": projectID,
  });
}
