"use client";

import { getDistinctId } from "@/lib/analytics-client";

/** The PostHog project key and host the server-side events use. */
export type BrowserAnalyticsConfig = {
  key?: string;
  host?: string;
};

export const CLAIM_PAGE_VIEWED_CLIENT_EVENT =
  "create_db:claim_page_viewed_client";

/**
 * Sends `create_db:claim_page_viewed_client` straight from the browser with
 * posthog-js. It only fires where the page's JavaScript runs, so a real
 * browser visit can be told apart from an agent or bot that fetches the page.
 *
 * Privacy, as for the app's other events: no cookies and nothing new stored
 * (memory persistence, the existing localStorage id as the distinct id), no
 * person profiles, and no autocapture, pageviews, session recording, surveys
 * or feature flags. Never throws.
 */
export async function captureClaimPageViewedClient(
  config: BrowserAnalyticsConfig | undefined,
  projectID: string,
  /** Extra properties, such as `claim-state`; the existing ones never change. */
  extra: Record<string, unknown> = {}
): Promise<void> {
  const key = config?.key;
  const host = config?.host?.replace(/\/+$/, "");
  if (!key || !host || typeof window === "undefined") {
    return;
  }

  try {
    const { default: posthog } = await import("posthog-js");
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
    posthog.capture(CLAIM_PAGE_VIEWED_CLIENT_EVENT, {
      "project-id": projectID,
      ...extra,
    });
  } catch {
    // Analytics must never break the claim page.
  }
}
