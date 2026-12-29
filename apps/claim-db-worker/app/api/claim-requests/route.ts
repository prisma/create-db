import { type NextRequest, NextResponse } from "next/server";
import { createClaimEventQueue } from "@/lib/analytics";
import {
  POLL_INTERVAL_MS,
  REQUEST_LIFETIME_MS,
  agentClaimEnabled,
  claimRequests,
  newMatchingCode,
  newPollToken,
  newRequestId,
  sha256Hex,
} from "@/lib/claim-approval/requests";
import { parseApprovalClient } from "@/lib/claim-approval/names";
import { parseDeletionDate } from "@/lib/deletion-time";
import { isProjectId, readProjectStatus } from "@/lib/project-status";
import { getBaseUrl } from "@/lib/response-utils";
import { buildRateLimitKey } from "@/lib/server/ratelimit";
import { checkStatusLimit } from "@/lib/server/status-limit";

const headers = { "Cache-Control": "no-store" };
const answer = (status: number, body: Record<string, unknown>) =>
  NextResponse.json(body, { status, headers });

/**
 * `POST /api/claim-requests` with `{ projectID, client }`: opens a request to
 * keep a database, for `create-db claim --wait`. Answers 201 with the page to
 * open and the token that reads the status. Opening one changes nothing about
 * the database. 404 while the feature is off, 409 with a `status` for a
 * database that can no longer be claimed.
 */
export async function POST(request: NextRequest) {
  if (!agentClaimEnabled()) {
    return answer(404, { error: "not_enabled" });
  }
  const limit = await checkStatusLimit(buildRateLimitKey(request));
  if (limit !== "allowed") {
    return limit === "denied"
      ? answer(429, { error: "rate_limited" })
      : answer(503, { error: "unavailable" });
  }

  const body = (await request.json().catch(() => null)) as {
    projectID?: unknown;
    client?: unknown;
  } | null;
  const projectID = body?.projectID;
  if (!isProjectId(projectID)) {
    return answer(400, { error: "invalid_project_id" });
  }

  const { state, outcome, deletionDate } = await readProjectStatus(projectID);
  if (state === "unknown") {
    return answer(503, { error: "unavailable" });
  }
  if (state === "claimed_or_deleted") {
    return answer(409, {
      error: "not_claimable",
      status:
        outcome === "claimed" ? "already_claimed" : (outcome ?? "gone"),
    });
  }

  const id = newRequestId();
  const pollToken = newPollToken();
  const code = newMatchingCode();
  const client = parseApprovalClient(body?.client);
  // Never longer than the database lives.
  const expiresAt = Math.min(
    Date.now() + REQUEST_LIFETIME_MS,
    parseDeletionDate(deletionDate) ?? Infinity
  );
  try {
    const opened = await claimRequests().openClaimRequest(id, {
      projectID,
      code,
      pollTokenHash: await sha256Hex(pollToken),
      client,
      expiresAt,
    });
    if (!opened) throw new Error("The request was not stored");
  } catch {
    console.error("Failed to open a claim request");
    return answer(503, { error: "unavailable" });
  }

  createClaimEventQueue()("create_db:claim_approval_started", {
    "project-id": projectID,
    "claim-route": "approval",
    "approval-client": client,
  });
  return answer(201, {
    requestId: id,
    approvalUrl: `${getBaseUrl(request)}/keep/${id}`,
    code,
    pollToken,
    expiresAt: new Date(expiresAt).toISOString(),
    pollIntervalMs: POLL_INTERVAL_MS,
  });
}
