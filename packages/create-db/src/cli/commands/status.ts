import { z } from "zod";

import { getClaimWorkerUrl } from "../../core/services.js";
import {
  buildClaimUrl,
  lookupProjectStatus,
  type StatusError,
} from "../../core/status.js";
import { printError, printJson, printSuccess } from "../output.js";

export const StatusFlags = z.object({
  projectId: z
    .string()
    .describe("projectId")
    .meta({ positional: true }),
  json: z
    .boolean()
    .optional()
    .default(false)
    .describe("Output machine-readable JSON")
    .meta({ alias: "j" }),
});

export type StatusFlagsInput = z.infer<typeof StatusFlags>;

/**
 * Exit once stdout and stderr have flushed, so JSON written to a pipe isn't
 * cut off.
 */
export async function exitWhenFlushed(code: number): Promise<never> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))
    )
  );
  process.exit(code);
}

/**
 * Prints a failed lookup and exits with 1: with `--json`, one JSON object on
 * stdout in the DR-9404 shape; the message and hint always go to stderr.
 */
export async function failLookup(
  error: StatusError,
  json: boolean
): Promise<never> {
  if (json) {
    printJson(error);
  }
  printError(error.hint ? `${error.message}\n${error.hint}` : error.message);
  return exitWhenFlushed(1);
}

/**
 * `create-db status <projectId>`: whether a database can still be claimed.
 * Exits 0 for both states (`unclaimed`, `claimed_or_deleted`) and 1 when the
 * state can't be read.
 */
export async function handleStatus(input: StatusFlagsInput): Promise<void> {
  const projectId = input.projectId.trim();
  const claimWorkerUrl = getClaimWorkerUrl();
  const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
  if (!lookup.success) {
    return failLookup(lookup, input.json);
  }

  const { state } = lookup.status;
  const claimUrl =
    state === "unclaimed" ? buildClaimUrl(claimWorkerUrl, projectId) : undefined;

  if (input.json) {
    printJson({ success: true, projectId, state, ...(claimUrl ? { claimUrl } : {}) });
    return;
  }

  if (state === "unclaimed") {
    printSuccess(`${projectId} is unclaimed.`);
    console.log(`Claim it for free, no card: ${claimUrl}`);
    return;
  }

  console.log(
    `${projectId} is already claimed or has expired. If you claimed it, it is in your Prisma Console: https://console.prisma.io`
  );
  console.log("To get a new database, run: npx create-db@latest");
}
