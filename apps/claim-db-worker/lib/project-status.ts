import { getEnv } from "@/lib/env";

/**
 * Where a create-db database stands, as far as this worker can tell without
 * the visitor signing in (DR-9408).
 *
 * - `unclaimed`: the project is still create-db's; the claim page can claim it.
 * - `claimed_or_deleted`: create-db no longer has the project. It was either
 *   claimed into someone's workspace or deleted at the end of its lifetime.
 *   Without a stored claim record the Management API answers both with the
 *   same 404, so they are one state until such a record exists.
 * - `unknown`: the lookup failed; callers fall back to today's behaviour.
 */
export type ProjectState = "unclaimed" | "claimed_or_deleted" | "unknown";

export type ProjectStatus = {
  state: ProjectState;
  /** When the project was created, if the API said so. */
  createdAt?: string;
};

// Prisma project ids, such as `proj_...` or a bare cuid.
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export function isProjectId(value: unknown): value is string {
  return typeof value === "string" && PROJECT_ID_PATTERN.test(value);
}

/**
 * Looks the project up with create-db's own token. Never throws and never
 * returns the API's response text.
 */
export async function readProjectStatus(
  projectID: string
): Promise<ProjectStatus> {
  if (!isProjectId(projectID)) {
    return { state: "unknown" };
  }

  try {
    const env = getEnv();
    const response = await fetch(
      `https://api.prisma.io/v1/projects/${encodeURIComponent(projectID)}`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.INTEGRATION_TOKEN}`,
        },
      }
    );

    if (response.status === 404) {
      return { state: "claimed_or_deleted" };
    }
    if (!response.ok) {
      return { state: "unknown" };
    }

    const body = (await response.json().catch(() => ({}))) as {
      data?: { createdAt?: unknown };
      createdAt?: unknown;
    };
    const createdAt = body.data?.createdAt ?? body.createdAt;
    return {
      state: "unclaimed",
      ...(typeof createdAt === "string" && !Number.isNaN(Date.parse(createdAt))
        ? { createdAt: new Date(createdAt).toISOString() }
        : {}),
    };
  } catch {
    return { state: "unknown" };
  }
}
