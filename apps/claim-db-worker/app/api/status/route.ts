import { NextRequest, NextResponse } from "next/server";
import { checkStatusLimit } from "@/lib/server/status-limit";
import { isProjectId, readProjectStatus } from "@/lib/project-status";
import { buildRateLimitKey } from "@/lib/server/ratelimit";

/**
 * `GET /api/status?projectID=<id>`: where a create-db database stands, for
 * `create-db status` and agents. Answers `{ state }` (see `ProjectState`):
 * 200 for `unclaimed` and `claimed_or_deleted`, 503 for `unknown`. An
 * unclaimed database also has `deletionDate`, the time it is deleted (ISO
 * 8601 UTC), and a `claimed_or_deleted` one has `outcome`, `claimed` or
 * `deleted`, each when the create-db worker has a record of it. Released CLIs
 * reject a `state` they don't know, so the outcome is a field of its own. No
 * ids, owner or upstream text. Rate limited like the rest of the claim worker.
 */
export async function GET(request: NextRequest) {
  const headers = { "Cache-Control": "no-store" };
  const url = new URL(request.url);

  const limit = await checkStatusLimit(buildRateLimitKey(request));
  if (limit === "unavailable") {
    return NextResponse.json({ state: "unknown" }, { status: 503, headers });
  }
  if (limit === "denied") {
    return NextResponse.json(
      {
        error: "rate_limited",
        message: "Rate limit exceeded. Please try again later.",
      },
      { status: 429, headers }
    );
  }

  const projectID = url.searchParams.get("projectID");
  if (!isProjectId(projectID)) {
    return NextResponse.json(
      {
        error: "invalid_project_id",
        message: "Pass the database's project id as ?projectID=.",
      },
      { status: 400, headers }
    );
  }

  const status = await readProjectStatus(projectID);
  return NextResponse.json(
    {
      state: status.state,
      ...(status.deletionDate ? { deletionDate: status.deletionDate } : {}),
      ...(status.outcome ? { outcome: status.outcome } : {}),
    },
    {
      status: status.state === "unknown" ? 503 : 200,
      headers,
    }
  );
}
