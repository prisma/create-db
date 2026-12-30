import { os } from "@orpc/server";
import { createCli } from "trpc-cli";

import {
  type Region,
  type CreateDatabaseResult,
  type ProgrammaticCreateOptions,
} from "./types.js";
import {
  CreateFlags,
  RegionsFlags,
} from "./cli/flags.js";
import { version } from "../package.json";
import { getCommandName } from "./core/database.js";
import {
  handleCreate,
  handleRegions,
  handleStatus,
  handleClaim,
  StatusFlags,
  ClaimFlags,
} from "./cli/commands/index.js";
import { toCliJsonError } from "./cli/errors.js";
import { exitWhenFlushed, printError } from "./cli/output.js";
import { createDatabase, fetchRegions } from "./core/services.js";
import { parseTtlToMilliseconds, TTL_ALLOWED_VALUES_TEXT } from "./utils/ttl.js";

export type {
  Region,
  RegionId,
  CreateDatabaseResult,
  DatabaseResult,
  DatabaseError,
  ProgrammaticCreateOptions,
} from "./types.js";

export { isDatabaseError, isDatabaseSuccess, RegionSchema } from "./types.js";
export {
  CreateFlags,
  RegionsFlags,
  type CreateFlagsInput,
  type RegionsFlagsInput,
} from "./cli/flags.js";

/**
 * Run a command. Without `--json`, an error it throws is printed as its
 * message and hint on stderr and the command exits with 1; trpc-cli would
 * print the error object with its stack trace. With `--json` the error is
 * rethrown for the JSON error output (see cli.ts).
 */
async function runCommand<Input extends { json: boolean }>(
  handler: (input: Input) => Promise<void>,
  input: Input
): Promise<void> {
  try {
    await handler(input);
  } catch (cause) {
    if (input.json) {
      // trpc-cli takes only a plain Error, and a time limit throws a DOMException.
      throw cause instanceof DOMException ? new Error(cause.message, { cause }) : cause;
    }
    const { message, hint } = toCliJsonError(cause);
    printError(hint ? `${message}\n${hint}` : message);
    return exitWhenFlushed(1);
  }
}

const router = os.router({
  create: os
    .meta({
      description: "Create a new Prisma Postgres database",
      default: true,
    })
    .input(CreateFlags)
    .handler(async ({ input }) => runCommand(handleCreate, input)),

  regions: os
    .meta({ description: "List available Prisma Postgres regions" })
    .input(RegionsFlags)
    .handler(async ({ input }) => runCommand(handleRegions, input)),

  status: os
    .meta({
      description:
        "Check whether a database is unclaimed, or already claimed or expired. Without a projectId, checks the database in the env file",
    })
    .input(StatusFlags)
    .handler(async ({ input }) => runCommand(handleStatus, input)),

  claim: os
    .meta({ description: "Print or open the claim URL of a database" })
    .input(ClaimFlags)
    .handler(async ({ input }) => runCommand(handleClaim, input)),
});

/**
 * Create and return the CLI instance for create-db.
 * @returns The configured CLI instance
 */
export function createDbCli() {
  return createCli({
    router,
    name: getCommandName(),
    version,
    description: "Instantly create a temporary Prisma Postgres database",
  });
}

/**
 * Create a new Prisma Postgres database programmatically.
 * @param options - Options for creating the database
 * @returns A promise resolving to either a DatabaseResult or DatabaseError
 * @example
 * ```typescript
 * // Resolves once the direct connection works, or after 30 s at the latest.
 * // `result.ready` says which: `true`, or `false` when it had not answered by then.
 * // `result.pooledReady` says the same for the pooled connection, which can need up to
 * // 20 more seconds. Both are absent when the check could not be made.
 * // Pass `wait: false` to skip the wait, or `signal` (an AbortSignal) to stop it early:
 * // the result is then returned at once, with `ready: false` if it had not answered.
 * const result = await create({ region: "us-east-1" });
 * if (result.success) {
 *   // Keep the connection private. Share the claim details only with the owner.
 *   const { connectionString, claimUrl, deletionDate } = result;
 * }
 * ```
 */
export async function create(
  options?: ProgrammaticCreateOptions
): Promise<CreateDatabaseResult> {
  const ttlMs =
    typeof options?.ttl === "string"
      ? parseTtlToMilliseconds(options.ttl)
      : undefined;

  if (typeof options?.ttl === "string" && ttlMs === null) {
    return {
      success: false,
      error: "invalid_ttl",
      message: `Invalid ttl "${options.ttl}". Allowed values are ${TTL_ALLOWED_VALUES_TEXT}.`,
    };
  }

  return createDatabase(
    options?.region || "us-east-1",
    options?.userAgent,
    undefined,
    "programmatic",
    ttlMs ?? undefined,
    undefined,
    { wait: options?.wait, ...(options?.signal ? { signal: options.signal } : {}) }
  );
}

/**
 * List available Prisma Postgres regions programmatically.
 * @returns A promise resolving to an array of available regions
 * @example
 * ```typescript
 * const availableRegions = await regions();
 * console.log(availableRegions);
 * ```
 */
export async function regions(): Promise<Region[]> {
  return fetchRegions();
}
