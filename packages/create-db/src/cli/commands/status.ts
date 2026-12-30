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
  reminderClaimUrl,
  type ProjectStatus,
} from "../../core/status.js";
import { disableTelemetry } from "../../utils/analytics.js";
import type { CliJsonError, CliWarning } from "../errors.js";
import { TelemetryFlag } from "../flags.js";
import {
  CLAIM_LINK_ENDED,
  exitWhenFlushed,
  formatDeletionLine,
  printClaimLinkEnd,
  printError,
  printJson,
  printSuccess,
  printWarning,
  remainingTime,
} from "../output.js";

export const StatusFlags = z.object({
  projectId: z
    .string()
    .optional()
    .describe("projectId; without it, the database behind CLAIM_URL in the env file")
    .meta({ positional: true }),
  env: z
    .string()
    .optional()
    .describe("Without a projectId, read CLAIM_URL and DATABASE_EXPIRES_AT from the specified .env file (default: .env)")
    .meta({ alias: "e" }),
  json: z
    .boolean()
    .optional()
    .default(false)
    .describe("Output machine-readable JSON")
    .meta({ alias: "j" }),
  telemetry: TelemetryFlag,
});

export type StatusFlagsInput = z.infer<typeof StatusFlags>;

/**
 * Prints a failed lookup and exits with 1: with `--json`, one JSON object on
 * stdout in the DR-9404 shape; the message and hint always go to stderr.
 */
export async function failLookup(
  error: CliJsonError & { hint: string },
  json: boolean
): Promise<never> {
  if (json) {
    printJson(error);
  }
  printError(`${error.message}\n${error.hint}`);
  return exitWhenFlushed(1);
}

function printClaimedOrDeleted({ projectId, outcome }: ProjectStatus) {
  if (outcome === "claimed") {
    console.log(
      `${projectId} is already claimed. Open it in the Prisma Console: https://console.prisma.io`
    );
    return;
  }
  if (outcome === "deleted") {
    console.log(`${projectId} was deleted. To get a new database, run: npx create-db@latest`);
    return;
  }
  console.log(
    `${projectId} may already be claimed or expired. If you claimed it, it is in your Prisma Console: https://console.prisma.io`
  );
  console.log("To get a new database, run: npx create-db@latest");
}

/**
 * `create-db status` without a project id: a second chance to claim the
 * database of this folder. The database is the one behind `CLAIM_URL` in the
 * env file that `create-db --env` wrote. Prints what `status <projectId>`
 * prints, with the deletion time of `DATABASE_EXPIRES_AT` when the claim
 * service sends none. If the comment in the file says that this time can
 * change, or the claim link has an end of its own, there is a note instead.
 * When the state can't be checked, the claim link and the time from the file
 * are still printed, with a note, and the command exits with 0, as `claim`
 * does. A file without a usable `CLAIM_URL` exits with 1. `DATABASE_URL` is
 * never printed.
 */
async function handleSavedStatus(input: StatusFlagsInput): Promise<void> {
  // As it was given: a file name can start or end with a space.
  const envPath = input.env?.trim() ? input.env : ".env";
  const saved = readSavedDatabase(envPath);
  if (!saved.success) {
    return failLookup(saved, input.json);
  }

  const { projectId } = saved;
  const claimWorkerUrl = getClaimWorkerUrl();
  const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
  if (!lookup.success && !isClaimWorkerUrl(claimWorkerUrl)) {
    return failLookup(lookup, input.json);
  }
  const status = lookup.success ? lookup.status : undefined;

  if (status?.state === "claimed_or_deleted") {
    if (input.json) {
      printJson({
        success: true,
        projectId,
        state: status.state,
        ...(status.outcome ? { outcome: status.outcome } : {}),
      });
    } else {
      printClaimedOrDeleted(status);
    }
    return exitWhenFlushed(0);
  }

  const claimUrl = reminderClaimUrl(claimWorkerUrl, projectId);
  // The claim service's time when it sends one, else the time in the file,
  // counted from this machine's clock. That one can be old when the file's
  // comment says so, and it is old when the claim link has an end of its own.
  const dateCanBeOld =
    saved.dateCanChange || status?.claimLinkEndsAt !== undefined || status?.claimLinkEnded;
  const deletionDate =
    status?.deletionDate ?? (dateCanBeOld ? undefined : saved.deletionDate);
  const undated =
    deletionDate === undefined && saved.deletionDate !== undefined
      ? `The deletion time could not be checked. In ${envPath} it is ${saved.deletionDate}, but it is later if somebody asked to keep the database by email. Run this again in a minute.`
      : undefined;
  const remainingMs =
    deletionDate === undefined
      ? undefined
      : (status?.remainingMs ?? Date.parse(deletionDate) - Date.now());
  const unchecked = lookup.success
    ? undefined
    : `The live state of ${projectId} could not be checked: ${lookup.message}`;

  if (input.json) {
    const left = remainingTime(remainingMs, maxLifetime(status));
    const warnings: CliWarning[] = [
      ...(unchecked ? [{ code: "status_check_failed" as const, message: unchecked }] : []),
      ...(undated ? [{ code: "deletion_date_unknown" as const, message: undated }] : []),
    ];
    printJson({
      success: true,
      projectId,
      ...(status ? { state: status.state } : {}),
      claimUrl,
      ...(deletionDate ? { deletionDate } : {}),
      ...(left === undefined ? {} : { remainingSeconds: Math.floor(left / 1000) }),
      claimLinkEndsAt: status?.claimLinkEndsAt,
      claimLinkEnded: status?.claimLinkEnded,
      nextStep: status?.claimLinkEnded && CLAIM_LINK_ENDED,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    for (const warning of warnings) printWarning(warning.message);
  } else {
    if (unchecked) {
      console.log(unchecked);
    } else {
      printSuccess(`${projectId} is unclaimed.`);
    }
    if (!status?.claimLinkEnded) console.log(`Claim it for free, no card: ${claimUrl}`);
    if (deletionDate) {
      console.log(formatDeletionLine(deletionDate, remainingMs, maxLifetime(status)));
    }
    if (undated) console.log(undated);
    printClaimLinkEnd(status);
  }

  // Without a link that works, this was no reminder.
  if (status?.claimLinkEnded) return exitWhenFlushed(0);

  // One event per reminder that printed a claim link. `project-id` matches
  // the claim events, so a claim can be joined to the reminder before it.
  // Never add the claim URL or anything else from the env file here.
  void sendAnalyticsEvent(
    "create_db:claim_reminder_shown",
    {
      command: getCommandName(),
      "project-id": projectId,
      "claim-state": status?.state ?? "unknown",
      "has-json-flag": input.json,
      "cli-version": version,
      platform: process.platform,
    },
    randomUUID()
  );
  await flushAnalytics();
  return exitWhenFlushed(0);
}

/**
 * `create-db status <projectId>`: whether a database can still be claimed,
 * and when it is deleted if the claim service knows. Exits 0 for both states
 * (`unclaimed`, `claimed_or_deleted`) and 1 when the state can't be read.
 * Without a project id, see {@link handleSavedStatus}.
 */
export async function handleStatus(input: StatusFlagsInput): Promise<void> {
  if (!input.telemetry) disableTelemetry();
  if (input.projectId === undefined) {
    return handleSavedStatus(input);
  }

  const projectId = input.projectId.trim();
  const claimWorkerUrl = getClaimWorkerUrl();
  const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
  if (!lookup.success) {
    return failLookup(lookup, input.json);
  }

  const { state, outcome, deletionDate, remainingMs, claimLinkEndsAt, claimLinkEnded } =
    lookup.status;
  const claimUrl =
    state === "unclaimed" ? projectClaimUrl(claimWorkerUrl, projectId) : undefined;

  if (input.json) {
    printJson({
      success: true,
      projectId,
      state,
      ...(outcome ? { outcome } : {}),
      ...(claimUrl ? { claimUrl } : {}),
      ...(deletionDate ? { deletionDate } : {}),
      claimLinkEndsAt,
      claimLinkEnded,
      nextStep: claimLinkEnded && CLAIM_LINK_ENDED,
    });
  } else if (state === "unclaimed") {
    printSuccess(`${projectId} is unclaimed.`);
    if (!claimLinkEnded) console.log(`Claim it for free, no card: ${claimUrl}`);
    if (deletionDate) {
      console.log(formatDeletionLine(deletionDate, remainingMs, maxLifetime(lookup.status)));
    }
    printClaimLinkEnd(lookup.status);
  } else {
    printClaimedOrDeleted(lookup.status);
  }
  return exitWhenFlushed(0);
}
