import { NextRequest, NextResponse } from "next/server";
import { getEnv } from "@/lib/env";
import { isProjectId, readProjectStatus } from "@/lib/project-status";
import { buildRateLimitKey } from "@/lib/server/ratelimit";

/**
 * `GET /api/status?projectID=<id>`: where a create-db database stands, for
 * the claim page, `create-db status` and agents. Answers
 * `{ projectId, state, createdAt? }`; see `ProjectState`. Holds no secrets and
 * shares the claim worker's rate limit.
 */
export async function GET(request: NextRequest) {
  const env = getEnv();
  const url = new URL(request.url);

  const { success } = await env.CLAIM_DB_RATE_LIMITER.limit({
    key: buildRateLimitKey(request),
  });
  if (!success) {
    return NextResponse.json(
      {
        error: "rate_limited",
        message: "Rate limit exceeded. Please try again later.",
      },
      { status: 429 }
    );
  }

  const projectID = url.searchParams.get("projectID");
  if (!isProjectId(projectID)) {
    return NextResponse.json(
      {
        error: "invalid_project_id",
        message: "Pass the database's project id as ?projectID=.",
      },
      { status: 400 }
    );
  }

  const status = await readProjectStatus(projectID);
  return NextResponse.json(
    { projectId: projectID, ...status },
    {
      status: status.state === "unknown" ? 503 : 200,
      headers: { "Cache-Control": "no-store" },
    }
  );
}
