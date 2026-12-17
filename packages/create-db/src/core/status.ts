import { getCommandName } from "./database.js";

/**
 * Where a create-db database stands, from the claim worker's
 * `GET /api/status` (DR-9408). The worker answers `{ state }` only:
 *
 * - `unclaimed`: still create-db's; it can be claimed.
 * - `claimed_or_deleted`: claimed into a Prisma account, or deleted at the
 *   end of its lifetime. Without signing in the two give the same answer, so
 *   they are one state; the claim page's sign-in tells them apart.
 */
export type ProjectState = "unclaimed" | "claimed_or_deleted";

export type ProjectStatus = { projectId: string; state: ProjectState };

/**
 * A failed lookup, in the `--json` error shape of DR-9404 (#126):
 * `{ success: false, error, message, retryable, hint? }`.
 */
export type StatusError = {
  success: false;
  error:
    | "invalid_project_id"
    | "rate_limited"
    | "service_unreachable"
    | "api_error";
  message: string;
  retryable: boolean;
  hint: string;
  status?: number;
};

export type StatusLookup = { success: true; status: ProjectStatus } | StatusError;

// The hints #126 uses for the same errors, so agents see one wording.
const HINTS = {
  invalid_project_id:
    "Use the projectId that create-db printed, such as proj_abc123.",
  rate_limited: "Wait and retry. Reuse a database you already created if you can.",
  service_unreachable:
    "Check the internet connection and https://www.prisma-status.com/, then retry.",
  api_error_retryable: "Retry in a few seconds.",
} as const;

// Prisma project ids, such as `proj_...` or a bare cuid.
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export function isProjectId(value: string): boolean {
  return PROJECT_ID_PATTERN.test(value);
}

/**
 * The claim page of a database, in the same form as the claim URL `create`
 * prints: `utm_source` is the command name, `utm_medium=cli`, no
 * `utm_content`. Once #123 (DR-9412) merges, this calls its shared
 * `buildClaimUrl` in `core/claim-url.ts` instead.
 */
export function buildClaimUrl(claimWorkerUrl: string, projectId: string): string {
  const url = new URL(`${claimWorkerUrl.replace(/\/+$/, "")}/claim`);
  url.searchParams.set("projectID", projectId);
  url.searchParams.set("utm_source", getCommandName());
  url.searchParams.set("utm_medium", "cli");
  return url.toString();
}

function apiError(status: number | undefined, message: string): StatusError {
  const retryable = status === undefined || status >= 500;
  return {
    success: false,
    error: "api_error",
    message,
    retryable,
    hint: retryable
      ? HINTS.api_error_retryable
      : "Check the project ID and use the original claim link to sign in.",
    ...(status !== undefined ? { status } : {}),
  };
}

/**
 * Asks the claim worker where a database stands. Never throws. An invalid id
 * makes no request. Any answer other than a 200 with a known `state` is an
 * error, never a state.
 */
export async function lookupProjectStatus(
  claimWorkerUrl: string,
  projectId: string,
  fetchImpl: typeof fetch = fetch
): Promise<StatusLookup> {
  if (!isProjectId(projectId)) {
    return {
      success: false,
      error: "invalid_project_id",
      message: `"${projectId}" is not a project id.`,
      retryable: false,
      hint: HINTS.invalid_project_id,
    };
  }

  const url = new URL(`${claimWorkerUrl.replace(/\/+$/, "")}/api/status`);
  url.searchParams.set("projectID", projectId);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    return {
      success: false,
      error: "service_unreachable",
      message: "Cannot reach the claim service.",
      retryable: true,
      hint: HINTS.service_unreachable,
    };
  }

  if (response.status === 429) {
    return {
      success: false,
      error: "rate_limited",
      message: "Too many status checks from this address.",
      retryable: true,
      hint: HINTS.rate_limited,
      status: 429,
    };
  }

  const body = (await response.json().catch(() => undefined)) as
    | { state?: unknown }
    | undefined;
  if (
    response.status === 200 &&
    (body?.state === "unclaimed" || body?.state === "claimed_or_deleted")
  ) {
    return { success: true, status: { projectId, state: body.state } };
  }

  return apiError(
    response.status,
    response.status === 200
      ? "The claim service gave an answer this version of create-db doesn't know."
      : `The claim service could not check the database (status ${response.status}).`
  );
}
