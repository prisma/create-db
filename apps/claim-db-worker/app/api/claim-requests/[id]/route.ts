import { type NextRequest, NextResponse } from "next/server";
import {
  agentClaimEnabled,
  claimRequests,
  isRequestId,
  settledStatus,
  sha256Hex,
} from "@/lib/claim-approval/requests";
import { getClientIP } from "@/lib/server/ratelimit";
import { checkStatusLimit } from "@/lib/server/status-limit";

const headers = { "Cache-Control": "no-store" };
const answer = (status: number, body: Record<string, unknown>) =>
  NextResponse.json(body, { status, headers });

/**
 * `GET /api/claim-requests/<id>` with `Authorization: Bearer <poll token>`:
 * where the request stands, and nothing about the account, the workspace or
 * the database. An unknown id and a wrong token get the same 404.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!agentClaimEnabled()) {
    return answer(404, { error: "not_enabled" });
  }
  const limit = await checkStatusLimit(
    `GET:${getClientIP(request)}:/api/claim-requests`
  );
  if (limit !== "allowed") {
    return limit === "denied"
      ? answer(429, { error: "rate_limited" })
      : answer(503, { error: "unavailable" });
  }

  const { id } = await params;
  const token = /^Bearer ([a-f0-9]{64})$/.exec(
    request.headers.get("authorization") ?? ""
  )?.[1];
  if (!isRequestId(id) || !token) {
    return answer(404, { error: "not_found" });
  }
  try {
    const found = await claimRequests().pollClaimRequest(
      id,
      await sha256Hex(token)
    );
    if (!found) {
      return answer(404, { error: "not_found" });
    }
    let { status } = found;
    if (status === "expired" || status === "uncertain") {
      const view = await claimRequests().readClaimRequest(id);
      if (view) status = await settledStatus(view);
    }
    return answer(200, {
      status,
      expiresAt: new Date(found.expiresAt).toISOString(),
    });
  } catch {
    console.error("Failed to read a claim request");
    return answer(503, { error: "unavailable" });
  }
}
