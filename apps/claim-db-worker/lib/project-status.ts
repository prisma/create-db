import { getCloudflareContext } from "@opennextjs/cloudflare";
import { parseDeletionDate } from "@/lib/deletion-time";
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
  /**
   * When an `unclaimed` database is deleted: the time its delete workflow is
   * scheduled for, ISO 8601 UTC such as `2026-10-30T12:48:58Z` (DR-9407).
   * Absent when the create-db worker has no record of it, or could not be
   * asked in time.
   */
  deletionDate?: string;
};

// The status API can wait longer than the sign-in page.
const LOOKUP_TIMEOUT_MS = 1500;

// The deletion time is an extra: the longest an unclaimed state waits for it.
// A caller with a deadline of its own passes the time it has left instead.
const DELETION_DATE_TIMEOUT_MS = 250;

// Prisma project ids, such as `proj_...` or a bare cuid.
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export function isProjectId(value: unknown): value is string {
  return typeof value === "string" && PROJECT_ID_PATTERN.test(value);
}

/**
 * Looks the project up with create-db's own token. Never throws, never
 * returns the API's response text and defaults to a 1.5 s timeout (`unknown`).
 * An unclaimed database also gets its deletion time, when the create-db
 * worker has it within `deletionDateTimeoutMs` of this call (250 ms at most).
 */
export async function readProjectStatus(
  projectID: string,
  signal?: AbortSignal,
  deletionDateTimeoutMs: number = DELETION_DATE_TIMEOUT_MS
): Promise<ProjectStatus> {
  if (!isProjectId(projectID)) {
    return { state: "unknown" };
  }

  // Asked at the same time as the state, so it adds no wait of its own.
  const deletionDateLookup = readDeletionDate(
    projectID,
    Math.max(0, Math.min(deletionDateTimeoutMs, DELETION_DATE_TIMEOUT_MS))
  );
  const state = await readProjectState(projectID, signal);
  if (state !== "unclaimed") {
    return { state };
  }
  const deletionDate = await deletionDateLookup;
  return deletionDate ? { state, deletionDate } : { state };
}

async function readProjectState(
  projectID: string,
  signal?: AbortSignal
): Promise<ProjectState> {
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
        signal: signal ?? AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      }
    );

    // A bare 404 is the same for a claimed and a deleted project, so it is
    // never reported as one of the two.
    if (response.status === 404) {
      return "claimed_or_deleted";
    }
    return response.ok ? "unclaimed" : "unknown";
  } catch {
    return "unknown";
  }
}

/** The create-db worker, as this lookup calls it through its service binding. */
type DeletionDateSource = {
  getDeletionDate(projectID: string): Promise<string | null>;
};

/**
 * Asks the create-db worker when it deletes the project. Never throws and
 * never waits long: no binding, a create-db worker that does not have the
 * method yet, a slow or failed call and a value that is not a time all give
 * undefined.
 */
async function readDeletionDate(
  projectID: string,
  timeoutMs: number
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { env } = getCloudflareContext();
    const createDbWorker = (env as { CREATE_DB_WORKER?: DeletionDateSource })
      .CREATE_DB_WORKER;
    if (!createDbWorker) {
      return undefined;
    }
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    const deletionDate = await Promise.race([
      createDbWorker.getDeletionDate(projectID),
      timeout,
    ]);
    return typeof deletionDate === "string" &&
      parseDeletionDate(deletionDate) !== undefined
      ? deletionDate
      : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
