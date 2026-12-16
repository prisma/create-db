import { z } from "zod";

import { getClaimWorkerUrl } from "../../core/services.js";
import { buildClaimUrl, isProjectId, lookupProjectStatus } from "../../core/status.js";
import { openUrlInBrowser, printError, printJson, printSuccess } from "../output.js";
import { exitWhenFlushed, failLookup } from "./status.js";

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
 * database. A database that is already claimed or deleted gets that answer
 * instead of a link that can't work. When the check itself fails, the link is
 * still given: the claim page checks again.
 */
export async function handleClaim(input: ClaimFlagsInput): Promise<void> {
  const projectId = input.projectId.trim();
  const claimWorkerUrl = getClaimWorkerUrl();

  const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
  if (!lookup.success && lookup.error === "invalid_project_id") {
    return failLookup(lookup, input.json);
  }
  if (lookup.success && lookup.status.state === "claimed_or_deleted") {
    const message = `${projectId} is already claimed or has expired, so there is nothing to claim. If you claimed it, it is in your Prisma Console: https://console.prisma.io. To get a new database, run: npx create-db@latest`;
    if (input.json) {
      printJson({ success: false, error: "claimed_or_deleted", message });
    }
    printError(message);
    return exitWhenFlushed(1);
  }

  // Only a project id reaches the URL (checked above).
  const claimUrl = isProjectId(projectId)
    ? buildClaimUrl(claimWorkerUrl, projectId)
    : "";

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
      ...(lookup.success ? { state: lookup.status.state } : {}),
      ...(input.open ? { opened } : {}),
    });
    return;
  }

  if (opened) {
    printSuccess("Opened the claim page in your browser.");
  }
  console.log(`Claim it for free, no card: ${claimUrl}`);
}
