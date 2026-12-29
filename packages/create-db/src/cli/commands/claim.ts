import { z } from "zod";

import { isClaimWorkerUrl } from "../../core/claim-url.js";
import { getClaimWorkerUrl } from "../../core/services.js";
import { projectClaimUrl, lookupProjectStatus } from "../../core/status.js";
import {
  exitWhenFlushed,
  formatDeletionLine,
  openUrlInBrowser,
  printError,
  printJson,
  printSuccess,
} from "../output.js";
import { handleClaimWait } from "./claim-wait.js";
import { failLookup } from "./status.js";

export const ClaimFlags = z.object({
  projectId: z
    .string()
    .describe("projectId")
    .meta({ positional: true }),
  open: z
    .boolean()
    .optional()
    .default(false)
    .describe("Open the claim URL in your browser")
    .meta({ alias: "o" }),
  // Not in the help while the claim service has it switched off.
  wait: z
    .boolean()
    .optional()
    .default(false)
    .describe("Let the user decide in the browser, and wait for the answer"),
  json: z
    .boolean()
    .optional()
    .default(false)
    .describe("Output machine-readable JSON")
    .meta({ alias: "j" }),
});

export type ClaimFlagsInput = z.infer<typeof ClaimFlags>;

/**
 * `create-db claim <projectId>`: prints (or opens) the claim URL of a
 * database, with its state when the check works and its deletion time when
 * the claim service knows it. The link is given in every
 * state, as the claim page handles each: for `claimed_or_deleted` it offers
 * sign-in, which opens a database that is the visitor's and offers a new one
 * for a deleted one. An invalid id or worker URL exits 1 without
 * making a request or opening a browser. With `--wait`, see
 * {@link handleClaimWait}.
 */
export async function handleClaim(input: ClaimFlagsInput): Promise<void> {
  const projectId = input.projectId.trim();
  const claimWorkerUrl = getClaimWorkerUrl();

  const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
  if (
    !lookup.success &&
    (lookup.error === "invalid_project_id" || !isClaimWorkerUrl(claimWorkerUrl))
  ) {
    return failLookup(lookup, input.json);
  }
  if (input.wait) return handleClaimWait(projectId, input.json);

  const status = lookup.success ? lookup.status : undefined;
  const state = status?.state;
  const deletionDate = status?.deletionDate;

  // Only a checked project id reaches the URL and the browser.
  const claimUrl = projectClaimUrl(claimWorkerUrl, projectId);

  let opened = false;
  if (input.open) {
    const result = openUrlInBrowser(claimUrl);
    opened = result.success;
    if (!result.success) {
      printError(`Failed to open the claim URL: ${result.error}`);
    }
  }

  if (input.json) {
    printJson({
      success: true,
      projectId,
      claimUrl,
      ...(state ? { state } : {}),
      ...(status?.outcome ? { outcome: status.outcome } : {}),
      ...(deletionDate ? { deletionDate } : {}),
      ...(input.open ? { opened } : {}),
    });
    return exitWhenFlushed(0);
  }

  if (state === "claimed_or_deleted") {
    console.log(
      status?.outcome === "claimed"
        ? `${projectId} is already claimed. Open it in the Prisma Console: https://console.prisma.io`
        : status?.outcome === "deleted"
          ? `${projectId} was deleted. The claim page offers a new database.`
          : `${projectId} may already be claimed or expired. Sign in to check.`
    );
  }
  if (opened) {
    printSuccess("Opened the claim page in your browser.");
  }
  console.log(`Claim URL: ${claimUrl}`);
  if (deletionDate) console.log(formatDeletionLine(deletionDate, status?.remainingMs));
  return exitWhenFlushed(0);
}
