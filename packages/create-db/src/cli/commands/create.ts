import { version } from "../../../package.json";
import { select, isCancel } from "@clack/prompts";
import { randomUUID } from "crypto";

import type { CreateFlagsInput } from "../flags.js";
import type { AgentOffer, CreateDatabaseResult, DatabaseError, DatabaseResult, RegionId } from "../../types.js";
import { isUuidV4, type CreateKey } from "../../core/create-key.js";
import { getCommandName, SAVED_KEY_USED_UP } from "../../core/database.js";
import { isClaimWorkerUrl } from "../../core/claim-url.js";
import type { ServiceHealth } from "../../core/regions.js";
import { connectionHost, type WaitResult } from "../../core/readiness.js";
import { projectClaimUrl, readSavedDatabase } from "../../core/status.js";
import { agentName, isPlainOutput } from "../../utils/agent-env.js";
import { readUserEnvFile } from "../../utils/env-utils.js";
import { disableTelemetry, isTelemetryEnabled } from "../../utils/analytics.js";
import {
  sendAnalyticsEvent,
  flushAnalytics,
  ensureOnline,
  fetchClosestRegion,
  fetchRegions,
  validateRegionId,
  createDatabase,
  getClaimWorkerUrl,
  getCreateKey,
  idempotencyKeyFromEnv,
} from "../../core/services.js";
import {
  browserWarning,
  clipboardWarning,
  databaseErrorAdvice,
  databaseErrorToJson,
  envPathError,
  idempotencyUnsupportedError,
  interactiveNeedsTtyError,
  invalidIdempotencyKeyError,
  missingConnectionStringText,
  noConnectionStringError,
  readinessWarning,
  type CliWarning,
} from "../errors.js";
import { createWaitInterrupt } from "../interrupt.js";
import { formatPlainQuestion } from "../question.js";
import {
  envFileCommentWithOffer,
  exitWhenFlushed,
  flushOutput,
  showIntro,
  showOutro,
  showCancelled,
  terminalOptions,
  createSpinner,
  envPathProblem,
  printDatabaseResult,
  printPlainDatabaseResult,
  printJson,
  printError,
  printSuccess,
  printWarning,
  printClaimReminder,
  printReusedNote,
  formatJsonResult,
  formatPooledLine,
  withOutputMode,
  writeEnvFile,
  copyToClipboard,
  openUrlInBrowser,
  type EnvKey,
  type OutputMode,
} from "../output.js";

/** "A", "A and B", "A, B and C". */
function listKeys(keys: EnvKey[]): string {
  return keys.length < 2
    ? keys.join("")
    : `${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}`;
}

/**
 * Said on stderr in every mode when --env kept an existing DATABASE_URL: the
 * file then has it next to the CLAIM_URL and DATABASE_EXPIRES_AT of this run,
 * which can be for another database.
 */
function keptDatabaseUrlNote(envPath: string, { reused }: DatabaseResult): string {
  const owner = reused
    ? "It may be for another database than CLAIM_URL and DATABASE_EXPIRES_AT."
    : "CLAIM_URL and DATABASE_EXPIRES_AT are for the new database, not for that DATABASE_URL.";
  return `No connection string was returned, so the existing DATABASE_URL in ${envPath} was left unchanged. ${owner}`;
}

/**
 * Said on stderr in every mode when --env wrote a new DATABASE_URL and left
 * an existing DATABASE_URL_POOLED alone, as no pooled connection string was
 * returned next to it: the two can then point at different databases. "Separate"
 * because a service with no direct endpoint returns the pooled string as the
 * connection string, and DATABASE_URL then holds it.
 */
function keptPooledUrlNote(envPath: string, { reused }: DatabaseResult): string {
  const owner = reused ? "It may be for another database" : "It is not for the new database";
  return `No separate pooled connection string was returned, so the existing DATABASE_URL_POOLED in ${envPath} was left unchanged. ${owner}: use DATABASE_URL, or remove DATABASE_URL_POOLED.`;
}

/**
 * Said on stderr with --json and --quiet, where stdout does not say it: the
 * old values, such as the URL of another database, are gone.
 */
function replacedNote(replaced: EnvKey[], envPath: string): string {
  return `Replaced the existing ${listKeys(replaced)} in ${envPath}.`;
}

/** Another database whose claim link `--env` is about to replace in the file. */
type EarlierDatabase = { projectId: string; claimUrl: string; deletionDate?: string };

/**
 * The file can hold the only copy of that link. Read before the file is written.
 * @returns undefined for a link of this same database, or when its time is over
 */
function earlierDatabase(envPath: string, result: DatabaseResult): EarlierDatabase | undefined {
  const saved = readSavedDatabase(envPath);
  const claimWorkerUrl = getClaimWorkerUrl();
  if (!saved.success || saved.projectId === result.projectId || !isClaimWorkerUrl(claimWorkerUrl)) {
    return undefined;
  }
  // The time in the file can be too early when its comment says so.
  const deletionDate = saved.dateCanChange ? undefined : saved.deletionDate;
  if (deletionDate && Date.parse(deletionDate) <= Date.now()) return undefined;
  return {
    projectId: saved.projectId,
    claimUrl: projectClaimUrl(claimWorkerUrl, saved.projectId),
    ...(deletionDate ? { deletionDate } : {}),
  };
}

function earlierDatabaseNote({ projectId, claimUrl, deletionDate }: EarlierDatabase, envPath: string) {
  return `${envPath} had the claim link of an earlier database, ${projectId}. ${deletionDate ? `Unless claimed, it is deleted at ${deletionDate}. ` : ""}To keep that one too, claim it: ${claimUrl}`;
}

/** The keys that --env wrote, in the order of the file. Never their values. */
function writtenKeys(result: DatabaseResult, kept: EnvKey[]): EnvKey[] {
  const keys: EnvKey[] = [
    // Without a connection string the file has the key at most, and no value.
    ...(result.connectionString ? (["DATABASE_URL"] as const) : []),
    ...(result.pooledConnectionString ? (["DATABASE_URL_POOLED"] as const) : []),
    "CLAIM_URL",
    "DATABASE_EXPIRES_AT",
  ];
  return keys.filter((key) => !kept.includes(key));
}

/**
 * Run --copy and --open once the database exists. A helper that fails only
 * warns on stderr and the command still exits with 0: an agent retries on a
 * non-zero exit, and that would not help here.
 * @returns The warnings, for the `--json` result
 */
async function applyCopyAndOpen(
  input: CreateFlagsInput,
  result: DatabaseResult,
  mode: OutputMode
): Promise<CliWarning[]> {
  // --json and --quiet keep stdout for the result alone.
  const silent = mode === "json" || mode === "quiet";
  const warnings: CliWarning[] = [];

  if (input.copy) {
    if (!result.connectionString) {
      printError("Connection string is unavailable, cannot copy to clipboard.");
      return exitWhenFlushed(1);
    }

    if (!copyToClipboard(result.connectionString).success) {
      warnings.push(
        clipboardWarning(
          mode === "json"
            ? "connectionString from the JSON output"
            : mode === "env"
              ? "DATABASE_URL in the env file"
              : "the connection string printed above"
        )
      );
    } else if (!silent) {
      printSuccess("Copied connection string to clipboard");
    }
  }

  if (input.open) {
    if (!openUrlInBrowser(result.claimUrl).success) {
      warnings.push(
        browserWarning(
          mode === "json" ? "claimUrl from the JSON output" : "the claim URL printed above"
        )
      );
    } else if (!silent) {
      printSuccess("Opened claim URL in browser");
    }
  }

  for (const warning of warnings) printWarning(warning.message);
  return warnings;
}

/**
 * What to say when the wait for the new database ended without an answer.
 * It is printed on stderr in every mode and listed in the `--json` result.
 * The command still exits with 0, as the database exists, unless a signal
 * stopped the wait.
 */
function waitWarnings(result: DatabaseResult, wait: WaitResult | undefined): CliWarning[] {
  if (!wait) return [];
  const warning = readinessWarning(wait, {
    direct: result.connectionString ? connectionHost(result.connectionString) : undefined,
    pooled: result.pooledConnectionString
      ? connectionHost(result.pooledConnectionString)
      : undefined,
  });
  return warning ? [warning] : [];
}

/**
 * End a command whose wait a signal stopped. The result is written by now:
 * drain it first, give the events a moment, then exit with the signal's code.
 * `--copy` and `--open` are not run after a signal.
 */
async function exitAfterInterrupt(code: number): Promise<never> {
  await flushOutput();
  await flushAnalytics();
  return exitWhenFlushed(code);
}

/**
 * The key from `--idempotency-key` or the environment, if there is one. Only
 * its form is checked here: the service also refuses keys that people copy
 * from documentation.
 */
function readExplicitKey(input: CreateFlagsInput): string | undefined {
  const isFlag = input.idempotencyKey !== undefined;
  const value = isFlag ? input.idempotencyKey : idempotencyKeyFromEnv();
  if (value !== undefined && !isUuidV4(value)) {
    throw invalidIdempotencyKeyError(isFlag ? "--idempotency-key" : "CREATE_DB_IDEMPOTENCY_KEY");
  }
  return value;
}

/** Without support, every run with the user's key would make another database. */
function checkKeySupport({ idempotencyKeys }: ServiceHealth, explicitKey?: string): void {
  if (explicitKey !== undefined && !idempotencyKeys) throw idempotencyUnsupportedError();
}

/**
 * Whether a failed create with a new key made no database for sure: nothing was
 * sent, or the service refused. A timeout (408) can come from a server in between.
 */
function hasNoDatabase({ status }: DatabaseError): boolean {
  return status === undefined || (status >= 400 && status < 500 && status !== 408);
}

/**
 * The key for this run. When the process ends in any way but a kill, the next
 * run can use what is left of it at once.
 */
function openKey(...args: Parameters<typeof getCreateKey>): CreateKey {
  const key = getCreateKey(...args);
  process.once("exit", () => key.markEnded());
  return key;
}

/**
 * Create the database, or get the one that the key of an earlier run made.
 * When that one can't be had any more, create a new one, once.
 * @returns The result, and the key it was made with
 */
async function createWithKey(
  firstKey: CreateKey | undefined,
  create: (key: CreateKey | undefined) => Promise<CreateDatabaseResult>
): Promise<{ created: CreateDatabaseResult; key: CreateKey | undefined }> {
  let key = firstKey;
  let created = await create(key);
  if (key && !created.success && created.error === SAVED_KEY_USED_UP) {
    const { region, ttlMs } = key;
    key.forget();
    key = openKey(undefined, { region, isRegionChosen: true, ttlMs });
    created = await create(key);
  }
  if (key?.source === "new" && !created.success && hasNoDatabase(created)) key.forget();
  return { created, key };
}

/**
 * How long the database still lives, for the hint next to its deletion time:
 * the lifetime that was asked for, or what is left of an earlier run's database.
 */
function remainingLifetime(result: DatabaseResult, ttlMs: number | undefined) {
  return result.reused ? Date.parse(result.deletionDate) - Date.now() : ttlMs;
}

export async function handleCreate(input: CreateFlagsInput): Promise<void> {
  const cliRunId = randomUUID();
  const CLI_NAME = getCommandName();

  // JSON keeps stdout available for a pipe. Its prompt goes to stderr.
  const promptOutput = input.json ? process.stderr : process.stdout;
  if (input.interactive && (!process.stdin.isTTY || isPlainOutput(promptOutput))) {
    const error = interactiveNeedsTtyError(input.json);
    if (input.json) throw error;
    console.error(error.message);
    return exitWhenFlushed(1);
  }

  const envPath = input.env;
  const envEnabled = envPath !== undefined;

  // Checked before anything is sent: once the database exists, a command that
  // fails and is run again can create another one.
  const envProblem = envEnabled ? envPathProblem(envPath) : undefined;
  if (envProblem) {
    const error = envPathError(envPath!, envProblem);
    if (input.json) throw error;
    console.error(`${error.message}\n${error.hint}`);
    return exitWhenFlushed(1);
  }

  const explicitKey = readExplicitKey(input);

  if (!input.telemetry) disableTelemetry();

  let userAgent: string | undefined = input.userAgent;
  // The names in .env are only for attribution, so an opt-out covers them too.
  if (!userAgent && isTelemetryEnabled()) {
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
      "has-no-wait-flag": !input.wait,
      "ttl-ms": input.ttl,
      "user-agent": userAgent || undefined,
      "cli-version": version,
      "node-version": process.version,
      platform: process.platform,
      arch: process.arch,
    },
    cliRunId
  );

  let region: string = input.region ?? "us-east-1";
  let isRegionChosen = input.region !== undefined;

  if (!input.region) {
    region = (await fetchClosestRegion()) ?? region;
  }

  const plain = isPlainOutput();
  if (input.json || envEnabled || input.quiet || plain) {
    if (input.interactive && !input.quiet) {
      await ensureOnline({ json: input.json });
      const regions = await fetchRegions();

      const selectedRegion = await select({
        ...terminalOptions(promptOutput),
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
      isRegionChosen = true;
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

    const health = await ensureOnline({ json: input.json });
    checkKeySupport(health, explicitKey);
    const firstKey = health.idempotencyKeys
      ? openKey(explicitKey, { region, isRegionChosen, ttlMs: input.ttl })
      : undefined;
    let wait: WaitResult | undefined;
    let offer: AgentOffer | undefined;
    // An agent asks the user, so plain output has the question only when one
    // reads it. In CI there is nobody to ask.
    const canAsk =
      process.env.CI === undefined &&
      (input.json || (agentName() !== "none" && !input.quiet));
    // SIGINT and SIGTERM stop the wait, not the process: see createWaitInterrupt.
    const interrupt = createWaitInterrupt();
    const { created, key } = await createWithKey(firstKey, (requestKey) =>
      createDatabase(
        requestKey?.region ?? region,
        userAgent,
        cliRunId,
        "cli",
        requestKey ? requestKey.ttlMs : input.ttl,
        { "has-json-flag": input.json },
        {
          key: requestKey,
          wait: input.wait,
          signal: interrupt.signal,
          onWaitStart: interrupt.listen,
          onWaitEnd: (ended) => (wait = ended),
          ...(canAsk ? { onAgentOffer: (made: AgentOffer) => (offer = made) } : {}),
        }
      )
    ).finally(interrupt.release);
    const ttlMs = key ? key.ttlMs : input.ttl;
    const stopCode = interrupt.exitCode();
    // After a signal the result is printed first; the events follow it.
    if (stopCode === undefined) await flushAnalytics();
    const envComment = offer && envPath && envFileCommentWithOffer(envPath);

    if (input.json) {
      if (!created.success) {
        printJson(databaseErrorToJson(created, key));
        return exitWhenFlushed(1);
      }

      const result = withOutputMode(created, "json");
      const earlier = envEnabled ? earlierDatabase(envPath!, result) : undefined;
      const writeResult = envEnabled
        ? writeEnvFile(
            envPath!,
            result.connectionString,
            result.claimUrl,
            result.deletionDate,
            result.pooledConnectionString,
            envComment
          )
        : null;
      const envFile = writeResult?.success
        ? {
            envFile: {
              path: envPath!,
              written: writtenKeys(result, writeResult.kept),
              replaced: writeResult.replaced,
              ...(earlier ? { earlierDatabase: earlier } : {}),
            },
          }
        : {};

      // Keep the recovery link even if the service omitted the connection
      // string or the local file could not be written.
      if (result.connectionString) {
        const notReady = waitWarnings(result, wait);
        for (const warning of notReady) printWarning(warning.message);
        // A failed --env write exits 1 before --copy and --open in every mode.
        const warnings =
          (writeResult && !writeResult.success) || stopCode !== undefined
            ? notReady
            : [...notReady, ...(await applyCopyAndOpen(input, result, "json"))];
        const writtenTo = writeResult?.success ? envPath : undefined;
        printJson(formatJsonResult({ ...result, ...envFile }, warnings, ttlMs, offer, writtenTo));
      } else {
        printJson({
          ...noConnectionStringError(key).toJson(),
          claimUrl: result.claimUrl,
          deletionDate: result.deletionDate,
          projectId: result.projectId,
          ...(result.reused ? { reused: true } : {}),
          ...envFile,
        });
      }

      if (writeResult && !writeResult.success) {
        printError(`Failed to write environment variables to ${envPath}: ${writeResult.error}`);
        return exitWhenFlushed(1);
      }
      if (writeResult?.replaced.length) {
        printError(replacedNote(writeResult.replaced, envPath!));
      }
      if (earlier) printError(earlierDatabaseNote(earlier, envPath!));
      if (writeResult?.kept.includes("DATABASE_URL")) {
        printError(keptDatabaseUrlNote(envPath!, result));
      }
      if (writeResult?.kept.includes("DATABASE_URL_POOLED")) {
        printError(keptPooledUrlNote(envPath!, result));
      }
      if (!result.connectionString) return exitWhenFlushed(1);
      if (stopCode !== undefined) return exitAfterInterrupt(stopCode);
      await flushOutput();
      key?.forget();
      return;
    }

    if (!created.success) {
      printError(created.message);
      printError(databaseErrorAdvice(created, key));
      return exitWhenFlushed(1);
    }

    const mode = input.quiet ? "quiet" : envEnabled ? "env" : "default";
    const result = withOutputMode(created, mode);
    const printQuestion = (writtenTo?: string) => {
      if (offer) console.log(formatPlainQuestion(result, offer, writtenTo));
    };
    const remainingMs = remainingLifetime(result, ttlMs);
    if (result.reused) printReusedNote();
    const warnIfNoConnectionString = (isFailure: boolean) => {
      if (!result.connectionString) printWarning(missingConnectionStringText(key, isFailure));
    };

    if (envEnabled) {
      const earlier = earlierDatabase(envPath!, result);
      const writeResult = writeEnvFile(
        envPath!,
        result.connectionString,
        result.claimUrl,
        result.deletionDate,
        result.pooledConnectionString,
        envComment
      );
      if (!writeResult.success) {
        if (input.quiet) {
          console.log(result.connectionString ?? "");
          printClaimReminder(result, "stderr", remainingMs);
        } else {
          console.log(`Connection string: ${result.connectionString ?? ""}`);
          if (result.pooledConnectionString) {
            console.log(formatPooledLine(result.pooledConnectionString));
          }
          printClaimReminder(result, "stdout", remainingMs);
          printQuestion();
        }
        warnIfNoConnectionString(true);
        for (const warning of waitWarnings(result, wait)) printWarning(warning.message);
        printError(`Failed to write environment variables to ${envPath}: ${writeResult.error}`);
        return exitWhenFlushed(1);
      }

      if (!input.quiet) {
        const replaced =
          writeResult.replaced.length > 0
            ? ` (replaced the existing ${listKeys(writeResult.replaced)})`
            : "";
        printSuccess(`Wrote ${listKeys(writtenKeys(result, writeResult.kept))} to ${envPath}${replaced}`);
        if (writeResult.kept.includes("DATABASE_URL")) {
          printError(keptDatabaseUrlNote(envPath!, result));
        }
        if (writeResult.kept.includes("DATABASE_URL_POOLED")) {
          printError(keptPooledUrlNote(envPath!, result));
        }
        if (earlier) printError(earlierDatabaseNote(earlier, envPath!));
        printClaimReminder(result, "stdout", remainingMs);
        printQuestion(envPath);
      } else {
        if (writeResult.replaced.length > 0) {
          printError(replacedNote(writeResult.replaced, envPath!));
        }
        if (earlier) printError(earlierDatabaseNote(earlier, envPath!));
        // --quiet keeps stdout for the connection string; the note still has
        // to be said, as the file can now mix two databases.
        if (writeResult.kept.includes("DATABASE_URL")) {
          printError(keptDatabaseUrlNote(envPath!, result));
        } else if (writeResult.kept.includes("DATABASE_URL_POOLED")) {
          printError(keptPooledUrlNote(envPath!, result));
        }
      }
    }

    if (input.quiet) {
      console.log(result.connectionString ?? "");
      printClaimReminder(result, "stderr", remainingMs);
    } else if (!envEnabled) {
      printPlainDatabaseResult(result, remainingMs);
      printQuestion();
    }

    // Without a connection string, --copy exits with 1.
    warnIfNoConnectionString(input.copy);
    for (const warning of waitWarnings(result, wait)) printWarning(warning.message);
    if (stopCode !== undefined) return exitAfterInterrupt(stopCode);
    await applyCopyAndOpen(input, result, mode);

    await flushOutput();
    key?.forget();
    return;
  }

  const health = await ensureOnline();
  checkKeySupport(health, explicitKey);

  showIntro();

  if (input.interactive) {
    const regions = await fetchRegions();

    const selectedRegion = await select({
      ...terminalOptions(),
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
    isRegionChosen = true;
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

  const firstKey = health.idempotencyKeys
    ? openKey(explicitKey, { region, isRegionChosen, ttlMs: input.ttl })
    : undefined;

  const spinner = createSpinner();
  spinner.start(firstKey?.region ?? region);

  let wait: WaitResult | undefined;
  let isFromEarlierRun = false;
  let announced = false;
  const announceCreated = () => {
    if (announced) return;
    announced = true;
    spinner.success(isFromEarlierRun ? "Found your database." : undefined);
  };
  // SIGINT and SIGTERM stop the wait, not the process: see createWaitInterrupt.
  // The spinner is ended at the signal, before it prints its own cancel line.
  const interrupt = createWaitInterrupt(announceCreated);
  const { created, key } = await createWithKey(firstKey, (requestKey) =>
    createDatabase(
      requestKey?.region ?? region,
      userAgent,
      cliRunId,
      "cli",
      requestKey ? requestKey.ttlMs : input.ttl,
      { "has-json-flag": input.json },
      {
        key: requestKey,
        wait: input.wait,
        signal: interrupt.signal,
        onWaitStart: (isReused) => {
          isFromEarlierRun = isReused;
          interrupt.listen();
          spinner.waiting();
        },
        onWaitEnd: (ended) => (wait = ended),
      }
    )
  )
    .catch((error: unknown) => {
      // A spinner that nobody ends says "Canceled" when the process exits.
      spinner.error("The create service gave no usable answer.");
      throw error;
    })
    .finally(interrupt.release);
  const stopCode = interrupt.exitCode();

  if (!created.success) {
    spinner.error(created.message);
    printError(databaseErrorAdvice(created, key));
    await flushAnalytics();
    process.exit(1);
  }

  const result = withOutputMode(created, "default");

  isFromEarlierRun = result.reused === true;
  announceCreated();
  if (result.reused) printReusedNote();
  printDatabaseResult(result, remainingLifetime(result, key ? key.ttlMs : input.ttl));

  // Without a connection string, --copy exits with 1.
  if (!result.connectionString) printWarning(missingConnectionStringText(key, input.copy));
  for (const warning of waitWarnings(result, wait)) printWarning(warning.message);
  if (stopCode === undefined) await applyCopyAndOpen(input, result, "default");

  showOutro();
  if (stopCode !== undefined) return exitAfterInterrupt(stopCode);
  await flushAnalytics();
  key?.forget();
}
