import pc from "picocolors";
import { CliError, proxyHint, serviceUnreachableError } from "../cli/errors.js";
import { exitWhenFlushed } from "../cli/output.js";
import {
  disableTelemetry,
  flushAnalytics,
  isTelemetryEnabled,
  sendAnalytics,
} from "../utils/analytics.js";
import { isPlainOutput } from "../utils/agent-env.js";
import { readEnvFile } from "../utils/env-utils.js";
import {
  cacheFolder,
  explicitCreateKey,
  openCreateKey,
  type CreateKey,
  type CreateKeyRequest,
} from "./create-key.js";
import { createDatabaseCore, type CreateDatabaseOptions } from "./database.js";
import { MAX_WAIT_CAP_MS } from "./readiness.js";
import {
  checkOnline,
  getClosestRegion,
  getRegions,
  validateRegion,
  type ServiceHealth,
} from "./regions.js";

// Which services to talk to comes only from the environment of the process.
const CREATE_DB_WORKER_URL =
  process.env.CREATE_DB_WORKER_URL || "https://create-db-temp.prisma.io";
const CLAIM_DB_WORKER_URL =
  process.env.CLAIM_DB_WORKER_URL || "https://create-db.prisma.io";
// The same goes for the key of the create request and the folder that keys are
// saved in: a .env file can be shared, and a key is a password.
// An empty key stays one, and is refused: the user asked for a key and has none.
const IDEMPOTENCY_KEY = process.env.CREATE_DB_IDEMPOTENCY_KEY;
const KEY_FOLDER = cacheFolder();
const urlsFromEnvironment = {
  CREATE_DB_WORKER_URL: Boolean(process.env.CREATE_DB_WORKER_URL),
  CLAIM_DB_WORKER_URL: Boolean(process.env.CLAIM_DB_WORKER_URL),
};

// The .env file of the current folder is for the user's app. It is read but not
// loaded, so what it sets for the app doesn't change this process. Only two
// things in it count as settings: DO_NOT_TRACK, unless the environment sets it,
// and the PRISMA_ACTOR names, which a create takes its label from. What
// `status` and `claim` look up in an env file, they read themselves.
const envFile = readEnvFile(".env")?.variables ?? {};
if (!isTelemetryEnabled({ DO_NOT_TRACK: process.env.DO_NOT_TRACK ?? envFile.DO_NOT_TRACK })) {
  disableTelemetry();
}

/** The service URLs that the .env file sets and that are not used, by name. */
export function unusedEnvFileUrls(): string[] {
  return (["CREATE_DB_WORKER_URL", "CLAIM_DB_WORKER_URL"] as const).filter(
    (name) => envFile[name] && !urlsFromEnvironment[name]
  );
}

export { flushAnalytics };

/** `CREATE_DB_IDEMPOTENCY_KEY`, from the environment of the process only. */
export function idempotencyKeyFromEnv(): string | undefined {
  return IDEMPOTENCY_KEY;
}

/**
 * The key for the create request: the user's own, or the one kept for this
 * folder. See create-key.ts.
 * @param explicitKey - The key the user gave, if any
 */
export function getCreateKey(
  explicitKey: string | undefined,
  request: CreateKeyRequest
): CreateKey {
  return explicitKey === undefined
    ? openCreateKey(KEY_FOLDER, CREATE_DB_WORKER_URL, request)
    : explicitCreateKey(explicitKey, request);
}

/** The claim worker's base URL, for the `status` and `claim` commands. */
export function getClaimWorkerUrl() {
  return CLAIM_DB_WORKER_URL;
}

/** The create worker's base URL, for `claim` with `--email` or `--code`. */
export function getCreateWorkerUrl() {
  return CREATE_DB_WORKER_URL;
}

/**
 * Send an analytics event to the create-db worker.
 * @param eventName - Name of the event to track
 * @param properties - Event properties
 * @param cliRunId - Unique identifier for this CLI run
 */
export function sendAnalyticsEvent(
  eventName: string,
  properties: Record<string, unknown>,
  cliRunId: string
) {
  return sendAnalytics(eventName, properties, cliRunId, CREATE_DB_WORKER_URL);
}

/**
 * Check if the create-db worker is online. When it is not: with `json`, throw
 * a `service_unreachable` error for the CLI's JSON error output; otherwise
 * print the error and exit.
 * @returns What the service says it can do
 */
export async function ensureOnline(options: { json?: boolean } = {}): Promise<ServiceHealth> {
  try {
    return await checkOnline(CREATE_DB_WORKER_URL);
  } catch {
    await flushAnalytics();
    if (options.json) throw serviceUnreachableError();
    if (isPlainOutput()) {
      const error = serviceUnreachableError();
      console.error(`${error.message}\n${error.hint}`);
      return exitWhenFlushed(1);
    }
    console.error(
      pc.bold(pc.red("\n✖ Error: Cannot reach Prisma Postgres API server.\n"))
    );
    console.error(
      pc.dim(
        `Check your internet connection or visit ${pc.green("https://www.prisma-status.com/")}\n`
      )
    );
    const hint = proxyHint();
    if (hint) console.error(pc.dim(`${hint}\n`));
    return exitWhenFlushed(1);
  }
}

/**
 * Fetch available Prisma Postgres regions from the worker.
 * @returns A promise resolving to an array of available regions
 */
export function fetchRegions() {
  return getRegions(CREATE_DB_WORKER_URL);
}

/** The region closest to this machine, or null when the service can't tell. */
export function fetchClosestRegion() {
  return getClosestRegion(CREATE_DB_WORKER_URL);
}

/**
 * Validate that a region ID is valid.
 * @param region - The region ID to validate
 * @throws If the region is invalid
 */
export async function validateRegionId(region: string) {
  try {
    return await validateRegion(region, CREATE_DB_WORKER_URL);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Invalid region")) {
      throw new CliError("invalid_region", error.message, {
        hint: "Run create-db regions to list available regions, then pass one with --region.",
      });
    }
    throw error;
  }
}

/**
 * `CREATE_DB_WAIT_MS`: the longest the wait for a new database may take, in
 * milliseconds. `0` skips the wait, like `--no-wait`. A value above 300000
 * (5 minutes) is treated as 300000. Anything that is not a whole number of
 * milliseconds is ignored.
 * @returns The limit, or undefined for the default
 */
export function waitCapFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const value = env.CREATE_DB_WAIT_MS?.trim();
  if (!value || !/^\d{1,9}$/.test(value)) return undefined;
  return Math.min(Number(value), MAX_WAIT_CAP_MS);
}

/**
 * Create a new Prisma Postgres database.
 * @param region - AWS region for the database
 * @param userAgent - Optional custom user agent string
 * @param cliRunId - Optional unique identifier for this CLI run
 * @param source - Whether called from CLI or programmatic API
 * @param ttlMs - Optional database lifetime in milliseconds
 * @param createdEventProperties - Extra properties for the `create_db:database_created` event
 * @param options - `wait: false` returns without waiting for the database to accept a connection; `signal` stops a wait that has started
 * @returns A promise resolving to the database creation result
 */
export function createDatabase(
  region: string,
  userAgent?: string,
  cliRunId?: string,
  source?: "programmatic" | "cli",
  ttlMs?: number,
  createdEventProperties?: Record<string, unknown>,
  options: Pick<
    CreateDatabaseOptions,
    "wait" | "signal" | "onWaitStart" | "onWaitEnd" | "onAgentOffer" | "key"
  > = {}
) {
  const waitCapMs = waitCapFromEnv();
  return createDatabaseCore(
    region,
    CREATE_DB_WORKER_URL,
    CLAIM_DB_WORKER_URL,
    userAgent,
    cliRunId,
    source,
    ttlMs,
    createdEventProperties,
    {
      ...options,
      // On unless the caller or the environment turns it off.
      wait: options.wait !== false && waitCapMs !== 0,
      ...(waitCapMs === undefined ? {} : { waitCapMs }),
    }
  );
}
