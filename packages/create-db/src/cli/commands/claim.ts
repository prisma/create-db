import { z } from "zod";

import { getClaimWorkerUrl } from "../../core/services.js";
import { buildClaimUrl, lookupProjectStatus } from "../../core/status.js";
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
 * database, with its state when the check works. The link is given in every
 * state, as the claim page handles each: for `claimed_or_deleted` it offers
 * sign-in, which opens a database that is the visitor's and offers a new one
 * for a deleted one. Exits 1 only for an id that isn't a project id, which
 * makes no request and opens nothing.
 */
export async function handleClaim(input: ClaimFlagsInput): Promise<void> {
  const projectId = input.projectId.trim();
  const claimWorkerUrl = getClaimWorkerUrl();

  const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
  if (!lookup.success && lookup.error === "invalid_project_id") {
    return failLookup(lookup, input.json);
  }
  const state = lookup.success ? lookup.status.state : undefined;

  // Only a checked project id reaches the URL and the browser.
  const claimUrl = buildClaimUrl(claimWorkerUrl, projectId);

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
      ...(input.open ? { opened } : {}),
    });
    return exitWhenFlushed(0);
  }

  if (state === "claimed_or_deleted") {
    console.log(
      `${projectId} is already claimed or has expired. Sign in on the claim page to find it, or to get a new one.`
    );
  }
  if (opened) {
    printSuccess("Opened the claim page in your browser.");
  }
  console.log(`Claim URL: ${claimUrl}`);
}
