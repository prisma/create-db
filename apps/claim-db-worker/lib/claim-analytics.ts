import { acqSourceProperties, parseAcqSource } from "./acq-source";
import { parseRegion } from "./claim-callback";
import { APPROVAL_RESULTS, parseApprovalClient } from "./claim-approval/names";
import { claimCampaign } from "./claim-campaign";
import { parseClaimPageVariant } from "./claim-page-variant";
import {
  analyticsId,
  analyticsProjectId,
  FAILURE_STEPS,
  oauthErrorCode,
} from "./claim-funnel";
import { parseSignInMethod } from "./sign-in-method";

type Properties = Record<string, unknown>;

// getDistinctId creates a UUID. Neither localStorage nor an inbound analytics
// request should be able to substitute arbitrary text for that UUID.
export function anonymousId(value: unknown): string {
  return typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
      value
    )
    ? value
    : "claim-db-worker";
}

const PAGE_PATHS = new Set([
  "/",
  "/claim",
  "/success",
  "/error",
  "/expired",
  "/db-unavailable",
  "/web",
  "/web/connect",
  "/web/schema",
  "/web/studio",
  "/test/claim",
  "/test/success",
  "/test/error",
]);

export function pagePath(path: unknown) {
  return typeof path === "string" && PAGE_PATHS.has(path) ? path : "other";
}

/** Rebuild properties at the final send boundary, including for events
 * received via /api/analytics. Never spread request or SDK properties. */
export function claimAnalyticsProperties(
  event: string,
  input: Properties
): Properties | undefined {
  if (event === "create_db:claim_page_viewed") {
    return {
      path: pagePath(input.path),
      distinct_id: anonymousId(input.distinct_id),
      ...acqSourceProperties({
        first: parseAcqSource(input["first-acq-source"]),
        last: parseAcqSource(input["acq-source"]),
      }),
    };
  }

  const project = analyticsProjectId(input["project-id"]);
  if (!project) return;
  const base = {
    "project-id": project,
    "claim-message-variant": "final",
    // Claims an agent asked for, to compare them with those from the link.
    ...(input["claim-route"] === "approval" && {
      "claim-route": "approval",
      "approval-client": parseApprovalClient(input["approval-client"]),
    }),
  };
  const retry =
    input["sign-in-retry"] === true ? { "sign-in-retry": true } : {};
  const recover = input.recover === true ? { recover: true } : {};
  const workspace = analyticsId(input["workspace-id"]);
  const database = analyticsId(input["database-id"]);
  const expired = analyticsProjectId(input["expired-project-id"]);
  const region = parseRegion(input.region);
  switch (event) {
    case "create_db:claim_viewed": {
      const campaign = claimCampaign(input);
      return {
        ...base,
        ...((input.utm_source === campaign.utm_source ||
          input.utm_source === "freebuff/agentic") && {
          utm_source: input.utm_source,
        }),
        ...(input.utm_medium === campaign.utm_medium && {
          utm_medium: campaign.utm_medium,
        }),
      };
    }
    case "create_db:claim_page_viewed_client": {
      const state = input["claim-state"];
      const outcome = input["claim-outcome"];
      const variant = parseClaimPageVariant(input["claim-page-variant"]);
      return {
        ...base,
        ...((state === "unclaimed" || state === "claimed_or_deleted" || state === "unknown") && {
          "claim-state": state,
        }),
        ...((outcome === "claimed" || outcome === "deleted") && {
          "claim-outcome": outcome,
        }),
        ...(variant && { "claim-page-variant": variant }),
      };
    }
    case "create_db:claim_approval_finished":
      return {
        ...base,
        "approval-result": APPROVAL_RESULTS.find(
          (result) => result === input["approval-result"]
        ),
      };
    case "create_db:claim_approval_started":
    case "create_db:claim_approval_viewed":
    case "create_db:claim_button_clicked":
    case "create_db:claim_success_page_viewed":
      return base;
    case "create_db:claim_sign_in_started": {
      const method = parseSignInMethod(input["sign-in-method"]);
      const { utm_content } = claimCampaign(input);
      return {
        ...base,
        ...recover,
        ...retry,
        ...(method && { "sign-in-method": method }),
        ...(utm_content && { utm_content }),
      };
    }
    case "create_db:claim_sign_in_retried":
      return { ...base, ...recover, ...retry };
    case "create_db:claim_callback_received":
      return {
        ...base,
        ...recover,
        ...retry,
        "has-code": input["has-code"] === true,
        "oauth-error": oauthErrorCode(input["oauth-error"]),
      };
    case "create_db:claim_already_owned":
      return { ...base, ...retry, "workspace-id": workspace };
    case "create_db:claim_failed":
      return {
        ...base,
        ...retry,
        "failure-step": FAILURE_STEPS.find(
          (step) => step === input["failure-step"]
        ),
        ...(typeof input["already-claimed"] === "boolean" && {
          "already-claimed": input["already-claimed"],
        }),
        "expired-project-id": expired,
        region,
      };
    case "create_db:claim_successful":
    case "create_db:claim_expired_recovered":
      return {
        ...base,
        ...retry,
        "workspace-id": workspace,
        "database-id": database,
        "expired-project-id": expired,
        region,
      };
  }
}
