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
 *   The Management API answers both with the same 404. `outcome` says which,
 *   when the create-db worker recorded it.
 * - `unknown`: the lookup failed; callers fall back to today's behaviour.
 */
export type ProjectState = "unclaimed" | "claimed_or_deleted" | "unknown";

export type ProjectOutcome = "claimed" | "deleted";

export type ProjectStatus = {
  state: ProjectState;
  /**
   * Which of the two a `claimed_or_deleted` database was. Absent when there
   * is no record of it (it left create-db before records were kept, or the id
   * is wrong), or when the create-db worker could not be asked in time.
   */
  outcome?: ProjectOutcome;
  /**
   * When an `unclaimed` database is deleted: the time its delete workflow is
   * scheduled for, ISO 8601 UTC such as `2026-10-30T12:48:58Z` (DR-9407).
   * Absent when the create-db worker has no record of it, or could not be
   * asked in time. Absent too when only the end of the claim link is missing
   * and must be sooner: this time alone would be wrong about the link.
   */
  deletionDate?: string;
  /**
   * When the public claim link of an `unclaimed` database ends, in the same
   * form. Only for a database that lives longer than its claim link, because
   * somebody asked to keep it by email. Absent for all others, and when the
   * create-db worker could not be asked in time.
   */
  claimLinkEndsAt?: string;
  /** Set once that time has passed. */
  claimLinkEnded?: true;
};

// The status API can wait longer than the sign-in page.
const LOOKUP_TIMEOUT_MS = 1500;

// The deletion time, the end of the claim link and the outcome are extras: the
// longest a state waits for one. Reading the record can take more than 250 ms,
// and no claim waits for it: the claim page has a deadline of its own and
// passes the time it has left. Only for a database that is gone does the page
// wait this long.
const DETAIL_TIMEOUT_MS = 1000;

// The longest a database lives that nobody asked to keep by email: 72 hours,
// and a minute of slack for two clocks that disagree slightly.
const LONGEST_FIRST_LIFETIME_MS = (72 * 60 + 1) * 60 * 1000;

// Prisma project ids, such as `proj_...` or a bare cuid.
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export function isProjectId(value: unknown): value is string {
  return typeof value === "string" && PROJECT_ID_PATTERN.test(value);
}

/**
 * Looks the project up with create-db's own token. Never throws, never
 * returns the API's response text and defaults to a 1.5 s timeout (`unknown`).
 * An unclaimed database also gets its deletion time and the end of its claim
 * link, and one that is gone its outcome, when the create-db worker has them
 * within 1 s of this call. `detailTimeoutMs` shortens that for a database that
 * can still be claimed. `onGone` is called once the database turns out to be
 * claimed or deleted, before the wait for which of the two.
 */
export async function readProjectStatus(
  projectID: string,
  signal?: AbortSignal,
  detailTimeoutMs: number = DETAIL_TIMEOUT_MS,
  onGone?: () => void
): Promise<ProjectStatus> {
  if (!isProjectId(projectID)) {
    return { state: "unknown" };
  }

  // Asked at the same time as the state, so they add no wait of their own.
  const timeoutMs = Math.max(0, Math.min(detailTimeoutMs, DETAIL_TIMEOUT_MS));
  const datesLookup = Promise.all([
    readDate((worker) => worker.getDeletionDate(projectID), timeoutMs),
    readDate((worker) => worker.getClaimLinkEnd(projectID), timeoutMs),
  ]);
  const outcomeLookup = readOutcome(projectID, DETAIL_TIMEOUT_MS);
  const state = await readProjectState(projectID, signal);
  if (state === "claimed_or_deleted") {
    onGone?.();
    const outcome = await outcomeLookup;
    return outcome ? { state, outcome } : { state };
  }
  if (state !== "unclaimed") {
    return { state };
  }
  const [deletionDate, claimLinkEndsAt] = await datesLookup;
  const status: ProjectStatus = { state };
  if (
    deletionDate &&
    (claimLinkEndsAt ||
      Date.parse(deletionDate) - Date.now() <= LONGEST_FIRST_LIFETIME_MS)
  ) {
    status.deletionDate = deletionDate;
  }
  if (claimLinkEndsAt) {
    status.claimLinkEndsAt = claimLinkEndsAt;
    if (Date.parse(claimLinkEndsAt) <= Date.now()) {
      status.claimLinkEnded = true;
    }
  }
  return status;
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

    // A bare 404 is the same for a claimed and a deleted project, so this
    // state never names one of the two.
    if (response.status === 404) {
      return "claimed_or_deleted";
    }
    return response.ok ? "unclaimed" : "unknown";
  } catch {
    return "unknown";
  }
}

/** The create-db worker, as this lookup calls it through its service binding. */
type CreateDbWorker = {
  getDeletionDate(projectID: string): Promise<string | null>;
  getClaimLinkEnd(projectID: string): Promise<string | null>;
  getProjectOutcome(projectID: string): Promise<string | null>;
};

/** A time the create-db worker has on record; undefined for a value that is not a time. */
async function readDate(
  ask: (worker: CreateDbWorker) => Promise<string | null>,
  timeoutMs: number
): Promise<string | undefined> {
  const date = await askCreateDbWorker(ask, timeoutMs);
  return typeof date === "string" && parseDeletionDate(date) !== undefined
    ? date
    : undefined;
}

/** Whether the project was claimed or deleted, as the create-db worker recorded it. */
async function readOutcome(
  projectID: string,
  timeoutMs: number
): Promise<ProjectOutcome | undefined> {
  const outcome = await askCreateDbWorker(
    (worker) => worker.getProjectOutcome(projectID),
    timeoutMs
  );
  return outcome === "claimed" || outcome === "deleted" ? outcome : undefined;
}

/**
 * Asks the create-db worker something. Never throws and never waits long: no
 * binding, a create-db worker that does not have the method yet, and a slow
 * or failed call all give undefined.
 */
async function askCreateDbWorker<T>(
  ask: (worker: CreateDbWorker) => Promise<T>,
  timeoutMs: number
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { env } = getCloudflareContext();
    const createDbWorker = (env as { CREATE_DB_WORKER?: CreateDbWorker })
      .CREATE_DB_WORKER;
    if (!createDbWorker) {
      return undefined;
    }
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    return await Promise.race([ask(createDbWorker), timeout]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
