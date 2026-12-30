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
import {
  projectClaimUrl,
  lookupProjectStatus,
  maxLifetime,
  readSavedDatabase,
} from "../../core/status.js";
import { agentName } from "../../utils/agent-env.js";
import { agentQuestionVariant } from "../../utils/agent-question-variant.js";
import { disableTelemetry } from "../../utils/analytics.js";
import { HINTS } from "../errors.js";
import { TelemetryFlag } from "../flags.js";
import {
  CLAIM_LINK_ENDED,
  exitWhenFlushed,
  formatDeletionLine,
  openUrlInBrowser,
  printClaimLinkEnd,
  printError,
  printJson,
  printSuccess,
} from "../output.js";
import { handleKeep } from "./keep.js";
import { failLookup } from "./status.js";

export const ClaimFlags = z.object({
  projectId: z
    .string()
    .optional()
    .describe("projectId; without it, the database behind CLAIM_URL in .env")
    .meta({ positional: true }),
  open: z
    .boolean()
    .optional()
    .default(false)
    .describe("Open the claim URL in your browser")
    .meta({ alias: "o" }),
  // The service has these switched off, so the help doesn't list them yet.
  email: z
    .string()
    .optional()
    .describe("After a yes to the question in needsUserDecision: keep the database and email the user a code")
    .meta({ hidden: true }),
  code: z
    .string()
    .optional()
    .describe("Finish with the 6-digit code from that email")
    .meta({ hidden: true }),
  env: z
    .string()
    .optional()
    .describe("With --email or --code: the .env file with the connection string (default: .env, then .env.local)")
    .meta({ alias: "e", hidden: true }),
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
 * the claim service knows it. For `claimed_or_deleted` the claim page offers
 * sign-in, which opens a database that is the visitor's and offers a new one
 * for a deleted one. An invalid id or worker URL exits 1 without
 * making a request or opening a browser.
 *
 * Without a project id, the database is the one behind `CLAIM_URL` in `.env`,
 * as in `create-db status`.
 *
 * With `--email` or `--code`, see {@link handleKeep}.
 */
export async function handleClaim(input: ClaimFlagsInput): Promise<void> {
  if (!input.telemetry) disableTelemetry();
  // Blank is a variable of the shell that isn't set. Any other name stays as it
  // was given: it can start or end with a space.
  const env = input.env?.trim() ? input.env : undefined;
  if (input.email !== undefined || input.code !== undefined || env) {
    if (input.projectId === undefined) {
      const onlyEnv = input.email === undefined && input.code === undefined;
      return failLookup(
        {
          success: false,
          error: "invalid_flag",
          message: onlyEnv
            ? "--env only works with --email or --code."
            : "--email and --code need the project id.",
          retryable: false,
          hint: onlyEnv ? HINTS.claim_link_in_env_file : HINTS.invalid_claim_flag,
        },
        input.json
      );
    }
    return handleKeep({ ...input, projectId: input.projectId, env });
  }
  const saved = input.projectId === undefined ? readSavedDatabase(".env") : undefined;
  if (saved && !saved.success) {
    return failLookup({ ...saved, hint: HINTS.no_saved_claim_link }, input.json);
  }
  const projectId = saved ? saved.projectId : input.projectId!.trim();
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
  // A link that has ended has nothing to open; printClaimLinkEnd says so.
  if (input.open && !status?.claimLinkEnded) {
    const result = openUrlInBrowser(claimUrl);
    opened = result.success;
    if (!result.success) {
      printError(`Failed to open the claim URL: ${result.error}`);
    }
  }

  // One event per run with a valid project id. For a database whose agent asks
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
      claimLinkEndsAt: status?.claimLinkEndsAt,
      claimLinkEnded: status?.claimLinkEnded,
      nextStep: status?.claimLinkEnded && CLAIM_LINK_ENDED,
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
  if (!status?.claimLinkEnded) console.log(`Claim URL: ${claimUrl}`);
  if (deletionDate) {
    console.log(formatDeletionLine(deletionDate, status?.remainingMs, maxLifetime(status)));
  }
  printClaimLinkEnd(status);
  await flushAnalytics();
  return exitWhenFlushed(0);
}
