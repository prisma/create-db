import fs from "fs";

import { HINTS, serviceUnreachableHint, type CliJsonError } from "../cli/errors.js";
import { parseDeletionDate, toDeletionDate } from "../utils/deletion-time.js";
import { ENV_IS_A_FILE, isUrl, readEnvFile } from "../utils/env-utils.js";
import { isProjectId } from "../utils/project-id.js";
import { MAX_TTL_MS } from "../utils/ttl.js";
import { buildClaimUrl, isClaimWorkerUrl } from "./claim-url.js";
import { getCommandName } from "./database.js";

/**
 * Where a create-db database stands, from the claim worker's
 * `GET /api/status` (DR-9408). The worker answers `{ state }`:
 *
 * - `unclaimed`: still create-db's; it can be claimed.
 * - `claimed_or_deleted`: the project was not found. It may have been
 *   claimed or deleted, or the ID may be incorrect. `outcome` says which of
 *   the first two it was, when the worker knows.
 */
export type ProjectState = "unclaimed" | "claimed_or_deleted";

export type ProjectOutcome = "claimed" | "deleted";

export type ProjectStatus = {
  projectId: string;
  state: ProjectState;
  /**
   * What happened to a `claimed_or_deleted` database. Absent when the worker
   * sends none: an older worker, no record of the database, or a wrong ID.
   */
  outcome?: ProjectOutcome;
  /**
   * When an `unclaimed` database is deleted, ISO 8601 UTC such as
   * `2026-10-30T12:48:58Z`. Absent when the worker sends none: an older
   * worker, or a database it has no record of.
   */
  deletionDate?: string;
  /**
   * Milliseconds from the worker's answer to `deletionDate`, counted on the
   * worker's clock (the `Date` header of its answer), so a wrong clock on
   * this machine cannot promise more time than is left. Absent without
   * `deletionDate` or a readable header.
   */
  remainingMs?: number;
  /**
   * When the public claim link ends, in the form of `deletionDate`. Only for a
   * database that somebody asked to keep by email: it lives longer than the link.
   */
  claimLinkEndsAt?: string;
  /** Set once the claim link has ended. */
  claimLinkEnded?: true;
};

const MAX_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** The longest a database can live: longer once somebody asked to keep it by email. */
export function maxLifetime(status?: ProjectStatus): number {
  return status?.claimLinkEndsAt || status?.claimLinkEnded ? MAX_KEPT_MS : MAX_TTL_MS;
}

export type StatusError = CliJsonError & {
  error: "invalid_project_id" | "rate_limited" | "service_unreachable" | "api_error";
  hint: string;
};

export type StatusLookup = { success: true; status: ProjectStatus } | StatusError;

/** Use the same command attribution as create, without an output mode. */
export function projectClaimUrl(claimWorkerUrl: string, projectId: string): string {
  return buildClaimUrl(claimWorkerUrl, { projectId, utmSource: getCommandName() });
}

/**
 * The link of a claim reminder, which `status` prints when it reads the
 * database from an env file: the attribution of {@link projectClaimUrl},
 * with `utm_content=reminder` to tell it apart from the link create printed.
 */
export function reminderClaimUrl(claimWorkerUrl: string, projectId: string): string {
  return buildClaimUrl(claimWorkerUrl, {
    projectId,
    utmSource: getCommandName(),
    utmContent: "reminder",
  });
}

export type SavedDatabase = {
  success: true;
  projectId: string;
  /** `DATABASE_EXPIRES_AT` of the file, ISO 8601 UTC, when it holds a time. */
  deletionDate?: string;
  /** Set when the comment in the file says so: the user could keep the database by email. */
  dateCanChange?: true;
};

export type SavedDatabaseError = CliJsonError & { error: "no_claim_url"; hint: string };

/**
 * The database an env file points to, as `create-db --env` wrote it: the
 * project id in `CLAIM_URL`, and `DATABASE_EXPIRES_AT`. Only a checked
 * project id is taken from the link, so no other text of the file reaches a
 * URL or the output. `DATABASE_URL` is not used.
 * @param envPath - Path to the env file
 */
export function readSavedDatabase(envPath: string): SavedDatabase | SavedDatabaseError {
  const fail = (message: string): SavedDatabaseError => ({
    success: false,
    error: "no_claim_url",
    message,
    retryable: false,
    hint: HINTS.no_claim_url,
  });

  const file = readEnvFile(envPath);
  if (!file) {
    if (isUrl(envPath)) return fail(ENV_IS_A_FILE);
    // A folder, or a file this user may not read, is there but is no env file.
    return fail(
      fs.existsSync(envPath)
        ? `No project id was given, and ${envPath} could not be read.`
        : `No project id was given, and no env file was found at ${envPath}.`
    );
  }
  const env = file.variables;
  if (!env.CLAIM_URL) {
    return fail(`No project id was given, and ${envPath} has no CLAIM_URL.`);
  }

  let projectId: string | null = null;
  try {
    projectId = new URL(env.CLAIM_URL).searchParams.get("projectID");
  } catch {
    // Not a URL: reported below, without the value.
  }
  if (!projectId || !isProjectId(projectId)) {
    return fail(`CLAIM_URL in ${envPath} is not a create-db claim link.`);
  }

  const deletionTime = parseDeletionDate(env.DATABASE_EXPIRES_AT);
  return {
    success: true,
    projectId,
    ...(deletionTime === undefined ? {} : { deletionDate: toDeletionDate(deletionTime) }),
    ...(file.dateCanChange ? { dateCanChange: true } : {}),
  };
}

function apiError(status: number, message: string): StatusError {
  const retryable = status >= 500;
  return {
    success: false,
    error: "api_error",
    message,
    retryable,
    hint: retryable
      ? HINTS.api_error_retryable
      : "Check that the claim service supports this version of create-db. You can still sign in with the original claim link.",
    status,
  };
}

/** Why no claim link can be made, found without a request. */
export function claimLinkProblem(
  claimWorkerUrl: string,
  projectId: string
): StatusError | undefined {
  if (!isProjectId(projectId)) {
    return {
      success: false,
      error: "invalid_project_id",
      // Another value can be a connection string, in any of its forms.
      message: /^[\w-]+$/.test(projectId)
        ? `"${projectId}" is not a project id.`
        : "That is not a project id.",
      retryable: false,
      hint: HINTS.invalid_project_id,
    };
  }

  if (!isClaimWorkerUrl(claimWorkerUrl)) {
    return {
      success: false,
      error: "api_error",
      message: "Invalid claim worker URL.",
      retryable: false,
      hint: HINTS.invalid_claim_url,
    };
  }
  return undefined;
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
  const problem = claimLinkProblem(claimWorkerUrl, projectId);
  if (problem) return problem;

  const url = new URL(`${claimWorkerUrl.replace(/\/+$/, "")}/api/status`);
  url.searchParams.set("projectID", projectId);

  let response: Response;
  let body:
    | {
        state?: unknown;
        deletionDate?: unknown;
        outcome?: unknown;
        claimLinkEndsAt?: unknown;
        claimLinkEnded?: unknown;
      }
    | undefined;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(3_000),
    });
    if (response.status === 200) {
      // A body read can time out after the headers arrive. Only a complete
      // but malformed response belongs on the unknown-state path below.
      body = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return undefined;
        throw error;
      });
    }
  } catch {
    return {
      success: false,
      error: "service_unreachable",
      message: "Cannot reach the claim service.",
      retryable: true,
      hint: serviceUnreachableHint(),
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

  if (body?.state === "unclaimed" || body?.state === "claimed_or_deleted") {
    // Anything that is not a time is left out; the state is still good.
    const deletionTime =
      body.state === "unclaimed" ? parseDeletionDate(body.deletionDate) : undefined;
    const answeredAt = Date.parse(response.headers.get("date") ?? "");
    const claimLinkEnd =
      body.state === "unclaimed" ? parseDeletionDate(body.claimLinkEndsAt) : undefined;
    return {
      success: true,
      status: {
        projectId,
        state: body.state,
        ...(body.state === "claimed_or_deleted" &&
        (body.outcome === "claimed" || body.outcome === "deleted")
          ? { outcome: body.outcome }
          : {}),
        ...(deletionTime === undefined ? {} : { deletionDate: toDeletionDate(deletionTime) }),
        ...(deletionTime === undefined || !Number.isFinite(answeredAt)
          ? {}
          : { remainingMs: deletionTime - answeredAt }),
        ...(claimLinkEnd === undefined ? {} : { claimLinkEndsAt: toDeletionDate(claimLinkEnd) }),
        ...(body.state === "unclaimed" && body.claimLinkEnded === true
          ? { claimLinkEnded: true }
          : {}),
      },
    };
  }

  return apiError(
    response.status,
    response.status === 200
      ? "The claim service gave an answer this version of create-db doesn't know."
      : `The claim service could not check the database (status ${response.status}).`
  );
}
