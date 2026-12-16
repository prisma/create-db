import { getCommandName } from "./database.js";

/**
 * Where a create-db database stands, from the claim worker's
 * `GET /api/status` (DR-9408):
 *
 * - `unclaimed`: still create-db's; it can be claimed.
 * - `claimed_or_deleted`: claimed into a Prisma account, or deleted at the
 *   end of its lifetime. The two can't be told apart without signing in yet.
 */
export type ProjectState = "unclaimed" | "claimed_or_deleted";

export type ProjectStatus = {
  projectId: string;
  state: ProjectState;
  /** When the database was created, if known. */
  createdAt?: string;
};

export type StatusLookup =
  | { success: true; status: ProjectStatus }
  | {
      success: false;
      error: "invalid_project_id" | "rate_limit_exceeded" | "status_unavailable";
      message: string;
    };

// Prisma project ids, such as `proj_...` or a bare cuid.
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export function isProjectId(value: string): boolean {
  return PROJECT_ID_PATTERN.test(value);
}

/** The claim page of a database, tagged like the claim URL `create` prints. */
export function buildClaimUrl(claimWorkerUrl: string, projectId: string): string {
  const url = new URL("/claim", claimWorkerUrl);
  url.searchParams.set("projectID", projectId);
  url.searchParams.set("utm_source", getCommandName());
  url.searchParams.set("utm_medium", "cli");
  return url.toString();
}

/** Asks the claim worker where a database stands. Never throws. */
export async function lookupProjectStatus(
  claimWorkerUrl: string,
  projectId: string,
  fetchImpl: typeof fetch = fetch
): Promise<StatusLookup> {
  if (!isProjectId(projectId)) {
    return {
      success: false,
      error: "invalid_project_id",
      message: `"${projectId}" is not a project id. Use the projectId that create-db printed, such as proj_abc123.`,
    };
  }

  const url = new URL("/api/status", claimWorkerUrl);
  url.searchParams.set("projectID", projectId);

  try {
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 429) {
      return {
        success: false,
        error: "rate_limit_exceeded",
        message: "Too many requests. Wait a minute and try again.",
      };
    }
    const body = (await response.json().catch(() => ({}))) as {
      state?: unknown;
      createdAt?: unknown;
    };
    if (
      response.ok &&
      (body.state === "unclaimed" || body.state === "claimed_or_deleted")
    ) {
      return {
        success: true,
        status: {
          projectId,
          state: body.state,
          ...(typeof body.createdAt === "string"
            ? { createdAt: body.createdAt }
            : {}),
        },
      };
    }
  } catch {
    // Reported below without the underlying error.
  }

  return {
    success: false,
    error: "status_unavailable",
    message:
      "Could not check the database right now. Try again in a minute, or open its claim URL.",
  };
}
