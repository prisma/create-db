import { z } from "zod";

import { getClaimWorkerUrl } from "../../core/services.js";
import {
  buildClaimUrl,
  lookupProjectStatus,
  type StatusLookup,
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

/** Prints a failed lookup and exits with 1. */
export async function failLookup(
  lookup: Extract<StatusLookup, { success: false }>,
  json: boolean
): Promise<never> {
  if (json) {
    printJson({ success: false, error: lookup.error, message: lookup.message });
  }
  printError(lookup.message);
  return exitWhenFlushed(1);
}

/** `create-db status <projectId>`: whether a database can still be claimed. */
export async function handleStatus(input: StatusFlagsInput): Promise<void> {
  const projectId = input.projectId.trim();
  const claimWorkerUrl = getClaimWorkerUrl();
  const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
  if (!lookup.success) {
    return failLookup(lookup, input.json);
  }

  const { status } = lookup;
  const claimUrl =
    status.state === "unclaimed"
      ? buildClaimUrl(claimWorkerUrl, projectId)
      : undefined;

  if (input.json) {
    printJson({ success: true, ...status, ...(claimUrl ? { claimUrl } : {}) });
    return;
  }

  if (status.state === "unclaimed") {
    printSuccess(`${projectId} is unclaimed.`);
    if (status.createdAt) {
      console.log(`Created ${status.createdAt}. Unclaimed databases are deleted when their time runs out.`);
    }
    console.log(`Claim it for free, no card: ${claimUrl}`);
    return;
  }

  console.log(
    `${projectId} is already claimed or has expired. If you claimed it, it is in your Prisma Console: https://console.prisma.io`
  );
  console.log("To get a new database, run: npx create-db@latest");
}
