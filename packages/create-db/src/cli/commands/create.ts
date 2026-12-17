import { version } from "../../../package.json";
import { select, isCancel } from "@clack/prompts";
import { randomUUID } from "crypto";

import type { CreateFlagsInput } from "../flags.js";
import type { RegionId, DatabaseResult } from "../../types.js";
import { getCommandName } from "../../core/database.js";
import { readUserEnvFile } from "../../utils/env-utils.js";
import { detectUserLocation, getRegionClosestToLocation } from "../../utils/geolocation.js";
import {
  sendAnalyticsEvent,
  flushAnalytics,
  ensureOnline,
  fetchRegions,
  validateRegionId,
  createDatabase,
} from "../../core/services.js";
import {
  databaseErrorToJson,
  interactiveNeedsTtyError,
  noConnectionStringError,
} from "../errors.js";
import {
  showIntro,
  showOutro,
  showCancelled,
  createSpinner,
  printDatabaseResult,
  printJson,
  printError,
  printSuccess,
  printClaimReminder,
  formatJsonResult,
  withOutputMode,
  writeEnvFile,
  copyToClipboard,
  openUrlInBrowser,
} from "../output.js";

function applyCopyFlag(result: DatabaseResult, quiet: boolean) {
  if (!result.connectionString) {
    printError("Connection string is unavailable, cannot copy to clipboard.");
    process.exit(1);
  }

  const copyResult = copyToClipboard(result.connectionString);
  if (!copyResult.success) {
    printError(`Failed to copy connection string: ${copyResult.error}`);
    process.exit(1);
  }

  if (!quiet) {
    printSuccess("Copied connection string to clipboard");
  }
}

function applyOpenFlag(result: DatabaseResult, quiet: boolean) {
  const openResult = openUrlInBrowser(result.claimUrl);
  if (!openResult.success) {
    printError(`Failed to open claim URL: ${openResult.error}`);
    process.exit(1);
  }

  if (!quiet) {
    printSuccess("Opened claim URL in browser");
  }
}

/**
 * Exit once stdout and stderr have flushed, so JSON written to a pipe isn't
 * cut off. trpc-cli exits with 0 after the handler returns, so setting
 * `process.exitCode` and returning would lose the failure code.
 */
async function exitWhenFlushed(code: number): Promise<never> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))
    )
  );
  process.exit(code);
}

export async function handleCreate(input: CreateFlagsInput): Promise<void> {
  const cliRunId = randomUUID();
  const CLI_NAME = getCommandName();
  const ttlMs = input.ttl;

  const interactiveMode = input.interactive && !input.quiet;
  // Reject a piped prompt before geolocation or any service requests.
  if (input.json && interactiveMode && !process.stdin.isTTY) {
    throw interactiveNeedsTtyError();
  }

  let userAgent: string | undefined = input.userAgent;
  if (!userAgent) {
    const userEnvVars = readUserEnvFile();
    if (userEnvVars.PRISMA_ACTOR_NAME && userEnvVars.PRISMA_ACTOR_PROJECT) {
      userAgent = `${userEnvVars.PRISMA_ACTOR_NAME}/${userEnvVars.PRISMA_ACTOR_PROJECT}`;
    }
  }

  void sendAnalyticsEvent(
    "create_db:cli_command_ran",
    {
      command: CLI_NAME,
      "has-region-flag": !!input.region,
      "has-interactive-flag": input.interactive,
      "has-json-flag": input.json,
      "has-env-flag": !!input.env,
      "has-ttl-flag": input.ttl !== undefined,
      "has-copy-flag": input.copy,
      "has-quiet-flag": input.quiet,
      "has-open-flag": input.open,
      "ttl-ms": ttlMs,
      "user-agent": userAgent || undefined,
      "cli-version": version,
      "node-version": process.version,
      platform: process.platform,
      arch: process.arch,
    },
    cliRunId
  );

  let region: RegionId = input.region ?? "us-east-1";

  if (!input.region) {
    const userLocation = await detectUserLocation();
    region = getRegionClosestToLocation(userLocation) ?? region;
  }

  const envPath = input.env;
  const envEnabled =
    typeof envPath === "string" && envPath.trim().length > 0;

  if (input.json || envEnabled || input.quiet) {
    if (interactiveMode) {
      await ensureOnline({ json: input.json });
      const regions = await fetchRegions();

      const promptOutput = input.json ? process.stderr : process.stdout;
      const selectedRegion = await select({
        output: promptOutput,
        message: "Choose a region:",
        options: regions.map((r) => ({
          value: r.id,
          label: r.name || r.id,
        })),
        initialValue:
          regions.find((r) => r.id === region)?.id || regions[0]?.id,
      });

      if (isCancel(selectedRegion)) {
        showCancelled(promptOutput);
        await flushAnalytics();
        process.exit(0);
      }

      region = selectedRegion as RegionId;
      void sendAnalyticsEvent(
        "create_db:region_selected",
        { region, "selection-method": "interactive" },
        cliRunId
      );
    } else if (input.region) {
      await validateRegionId(region);
      void sendAnalyticsEvent(
        "create_db:region_selected",
        { region, "selection-method": "flag" },
        cliRunId
      );
    }

    await ensureOnline({ json: input.json });
    const created = await createDatabase(
      region,
      userAgent,
      cliRunId,
      "cli",
      ttlMs,
      { "has-json-flag": input.json }
    );
    await flushAnalytics();

    if (input.json) {
      if (!created.success) {
        printJson(databaseErrorToJson(created));
        return exitWhenFlushed(1);
      }

      const result = withOutputMode(created, "json");
      const writeResult = envEnabled
        ? writeEnvFile(envPath!, result.connectionString, result.claimUrl)
        : null;

      // Keep the recovery link even if the service omitted the connection
      // string or the local file could not be written.
      if (result.connectionString) {
        printJson(formatJsonResult(result));
      } else {
        printJson({
          ...noConnectionStringError().toJson(),
          claimUrl: result.claimUrl,
          deletionDate: result.deletionDate,
          projectId: result.projectId,
        });
      }

      if (writeResult && !writeResult.success) {
        printError(`Failed to write environment variables to ${envPath}: ${writeResult.error}`);
        return exitWhenFlushed(1);
      }
      if (!result.connectionString) return exitWhenFlushed(1);
      return;
    }

    if (!created.success) {
      printError(created.message);
      process.exit(1);
    }

    const result = withOutputMode(created, input.quiet ? "quiet" : "env");

    if (envEnabled) {
      const writeResult = writeEnvFile(envPath!, result.connectionString, result.claimUrl);
      if (!writeResult.success) {
        if (input.quiet) {
          console.log(result.connectionString ?? "");
          printClaimReminder(result, "stderr");
        } else {
          console.log(`Connection string: ${result.connectionString ?? ""}`);
          printClaimReminder(result);
        }
        printError(`Failed to write environment variables to ${envPath}: ${writeResult.error}`);
        return exitWhenFlushed(1);
      }

      if (!input.quiet) {
        const written = writeResult.kept.includes("DATABASE_URL")
          ? "CLAIM_URL"
          : "DATABASE_URL and CLAIM_URL";
        const replacedNote =
          writeResult.replaced.length > 0
            ? ` (replaced the existing ${writeResult.replaced.join(" and ")})`
            : "";
        printSuccess(`Wrote ${written} to ${envPath}${replacedNote}`);
        if (writeResult.kept.includes("DATABASE_URL")) {
          printError(
            `No connection string was returned, so the existing DATABASE_URL in ${envPath} was left unchanged.`
          );
        }
        printClaimReminder(result);
      }
    }

    if (input.quiet) {
      console.log(result.connectionString ?? "");
      printClaimReminder(result, "stderr");
    }

    if (input.copy) {
      applyCopyFlag(result, input.quiet);
    }

    if (input.open) {
      applyOpenFlag(result, input.quiet);
    }

    return;
  }

  await ensureOnline();

  showIntro();

  if (input.interactive) {
    const regions = await fetchRegions();

    const selectedRegion = await select({
      message: "Choose a region:",
      options: regions.map((r) => ({ value: r.id, label: r.name || r.id })),
      initialValue:
        regions.find((r) => r.id === region)?.id || regions[0]?.id,
    });

    if (isCancel(selectedRegion)) {
      showCancelled();
      await flushAnalytics();
      process.exit(0);
    }

    region = selectedRegion as RegionId;
    void sendAnalyticsEvent(
      "create_db:region_selected",
      { region, "selection-method": "interactive" },
      cliRunId
    );
  } else if (input.region) {
    await validateRegionId(region);
    void sendAnalyticsEvent(
      "create_db:region_selected",
      { region, "selection-method": "flag" },
      cliRunId
    );
  }

  const spinner = createSpinner();
  spinner.start(region);

  const created = await createDatabase(
    region,
    userAgent,
    cliRunId,
    "cli",
    ttlMs,
    { "has-json-flag": input.json }
  );

  if (!created.success) {
    spinner.error(created.message);
    await flushAnalytics();
    process.exit(1);
  }

  const result = withOutputMode(created, "default");

  spinner.success();
  printDatabaseResult(result);

  if (input.copy) {
    applyCopyFlag(result, false);
  }

  if (input.open) {
    applyOpenFlag(result, false);
  }

  showOutro();
  await flushAnalytics();
}
