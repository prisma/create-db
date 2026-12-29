import { randomUUID } from "crypto";
import { z } from "zod";

import { version } from "../../../package.json";
import { isClaimWorkerUrl } from "../../core/claim-url.js";
import { getCommandName } from "../../core/database.js";
import {
  flushAnalytics,
  getClaimWorkerUrl,
  sendAnalyticsEvent,
} from "../../core/services.js";
import { projectClaimUrl, lookupProjectStatus } from "../../core/status.js";
import { agentName } from "../../utils/agent-env.js";
import { agentQuestionVariant } from "../../utils/agent-question-variant.js";
import { disableTelemetry } from "../../utils/analytics.js";
import { TelemetryFlag } from "../flags.js";
import {
  exitWhenFlushed,
  formatDeletionLine,
  openUrlInBrowser,
  printError,
  printJson,
  printSuccess,
} from "../output.js";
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
  json: z
    .boolean()
    .optional()
    .default(false)
    .describe("Output machine-readable JSON")
    .meta({ alias: "j" }),
  telemetry: TelemetryFlag,
});

export type ClaimFlagsInput = z.infer<typeof ClaimFlags>;

/**
 * `create-db claim <projectId>`: prints (or opens) the claim URL of a
 * database, with its state when the check works and its deletion time when
 * the claim service knows it. The link is given in every
 * state, as the claim page handles each: for `claimed_or_deleted` it offers
 * sign-in, which opens a database that is the visitor's and offers a new one
 * for a deleted one. An invalid id or worker URL exits 1 without
 * making a request or opening a browser.
 */
export async function handleClaim(input: ClaimFlagsInput): Promise<void> {
  if (!input.telemetry) disableTelemetry();
  const projectId = input.projectId.trim();
  const claimWorkerUrl = getClaimWorkerUrl();

  const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
  if (
    !lookup.success &&
    (lookup.error === "invalid_project_id" || !isClaimWorkerUrl(claimWorkerUrl))
  ) {
    return failLookup(lookup, input.json);
  }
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

  // One event per run that gives the claim link. For a database whose agent asks
  // whether to keep it, a run is the best sign of a yes. `project-id` matches
  // the create and claim events. Never add the claim URL here.
  void sendAnalyticsEvent(
    "create_db:claim_command_ran",
    {
      command: getCommandName(),
      "project-id": projectId,
      "agent-question-variant": agentQuestionVariant(projectId),
      agent: agentName(),
      "claim-state": state ?? "unknown",
      "has-open-flag": input.open,
      opened,
      "has-json-flag": input.json,
      "cli-version": version,
      platform: process.platform,
    },
    randomUUID()
  );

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
    await flushAnalytics();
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
  await flushAnalytics();
  return exitWhenFlushed(0);
}
