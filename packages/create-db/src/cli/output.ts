import { intro, outro, cancel, log, spinner as clackSpinner } from "@clack/prompts";
import { spawnSync } from "child_process";
import dotenv from "dotenv";
import fs from "fs";
import { Writable } from "node:stream";
import path from "path";
import pc from "picocolors";
import terminalLink from "terminal-link";

import type { AgentOffer, DatabaseResult } from "../types.js";
import type { CliWarning } from "./errors.js";
import { setClaimUrlParam } from "../core/claim-url.js";
import type { ProjectStatus } from "../core/status.js";
import { agentQuestionVariant } from "../utils/agent-question-variant.js";
import { isPlainOutput } from "../utils/agent-env.js";
import { formatDateInWords, parseDeletionDate, toDeletionDate } from "../utils/deletion-time.js";
import { DATE_CAN_CHANGE, envFlagUnlessDefault } from "../utils/env-utils.js";
import { MAX_TTL_MS } from "../utils/ttl.js";
import { formatSaveFirst, formatUserDecision } from "./question.js";

type OperationResult = { success: true } | { success: false; error: string };

/** Drain both streams before trpc-cli exits when the command returns. */
export async function flushOutput(): Promise<void> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))
    )
  );
}

/** trpc-cli exits with 0 on return, so failures must exit explicitly. */
export async function exitWhenFlushed(code: number): Promise<never> {
  await flushOutput();
  process.exit(code);
}

/**
 * Early versions of Node's styleText ignore NO_COLOR and some clack labels
 * arrive pre-styled. Strip only text styles, preserving picker controls.
 */
export function terminalOptions(output: NodeJS.WriteStream = process.stdout) {
  if (!process.env.NO_COLOR) return { output };

  const unstyled = new Writable({
    write(chunk, _encoding, done) {
      output.write(chunk.toString().replace(/\x1b\[[\d;]*m/g, ""));
      done();
    },
  });
  return { output: Object.assign(unstyled, { columns: output.columns, rows: output.rows }) };
}

/** Display the CLI intro message. */
export function showIntro() {
  intro(pc.bold(pc.cyan("🚀 Creating a Prisma Postgres database")), terminalOptions());
}

/** Display the CLI outro message. */
export function showOutro() {
  outro(pc.dim("Done!"), terminalOptions());
}

/** Display a cancellation message. */
export function showCancelled(output: NodeJS.WriteStream = process.stdout) {
  cancel(pc.red("Operation cancelled."), terminalOptions(output));
}

/** Shown by the spinner while create-db waits for the new database. */
export const WAITING_MESSAGE = "Waiting for the database to accept connections...";
const CREATED_MESSAGE = "Database created successfully!";

/**
 * Create a spinner for terminal output. Use static steps under NO_COLOR
 * so the spinner doesn't add cursor escapes to an unstyled result.
 * `waiting` changes the spinner's text once the database exists; the static
 * steps print nothing for it, so their output stays the same.
 *
 * The spinner reads the keyboard itself while it runs, and on Ctrl+C it ends
 * the process at once. That is fine while nothing exists yet. `waiting` gives
 * Ctrl+C back to the terminal, where it becomes SIGINT, so a command that is
 * stopped during the wait still prints the database it created.
 * @returns An object with start, waiting, success, and error methods
 */
export function createSpinner() {
  if (!process.stdout.isTTY || process.env.NO_COLOR) {
    const opts = terminalOptions();
    return {
      start: (region: string) => log.step(`Creating database in ${pc.cyan(region)}...`, opts),
      waiting: () => {},
      success: (message = CREATED_MESSAGE) => log.success(pc.green(message), opts),
      error: (message: string) => log.error(pc.red(`Error: ${message}`), opts),
    };
  }

  const s = clackSpinner();
  return {
    start: (region: string) => s.start(`Creating database in ${pc.cyan(region)}...`),
    waiting: () => {
      s.message(WAITING_MESSAGE);
      if (process.stdin.isTTY) process.stdin.setRawMode?.(false);
    },
    success: (message = CREATED_MESSAGE) => s.stop(pc.green(message)),
    error: (message: string) => s.stop(pc.red(`Error: ${message}`)),
  };
}

const MINUTE_MS = 60_000;

/**
 * Format the deletion date as ISO 8601 UTC to the second: the same text in
 * every locale and time zone, so it stays right when an agent relays it from
 * a sandbox in another zone.
 * @param deletionDate - ISO deletion date from the database result
 * @returns The formatted date, e.g. "2026-10-30T12:48:58Z"
 */
export function formatDeletionDate(deletionDate: string) {
  const time = parseDeletionDate(deletionDate);
  return time === undefined ? deletionDate : toDeletionDate(time);
}

/**
 * Format a length of time, cut to the minute so it never promises more. Above
 * 72 hours, cut to the day, with the slack of {@link remainingTime}.
 * @param ms - Milliseconds
 * @returns The duration, e.g. "29 days", "72 h", "1 h 59 min" or "30 min"
 */
export function formatDuration(ms: number) {
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 1) return "less than 1 min";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (minutes > MAX_TTL_MS / MINUTE_MS + 1) return `${Math.floor(hours / 24)} days`;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * The time left, when it is worth saying.
 * @param remainingMs - Time left
 * @param maxMs - The longest this database can live
 * @returns The same time, or undefined without one, and when it has passed
 *   or is longer than a database can live (a wrong clock)
 */
export function remainingTime(remainingMs?: number, maxMs = MAX_TTL_MS) {
  // A minute of slack for two clocks that disagree slightly.
  if (remainingMs === undefined || !(remainingMs > 0) || remainingMs > maxMs + MINUTE_MS) {
    return undefined;
  }
  return remainingMs;
}

/**
 * The deletion time in the text output of create, `status` and `claim`: ISO
 * 8601 UTC with a hint of how long that is from now.
 * @param deletionDate - ISO deletion date from the database result
 * @param remainingMs - Time left. The hint is left out without it, and when
 *   it has passed or is longer than a database can live (a wrong clock).
 * @param maxMs - The longest this database can live
 * @returns The time, e.g. "2026-10-30T12:48:58Z (in 72 h)"
 */
export function formatDeletionTime(deletionDate: string, remainingMs?: number, maxMs?: number) {
  const utc = formatDeletionDate(deletionDate);
  const left = remainingTime(remainingMs, maxMs);
  return left === undefined ? utc : `${utc} (in ${formatDuration(left)})`;
}

/**
 * The deletion line of the plain output, `status` and `claim`.
 * @param deletionDate - ISO deletion date
 * @param remainingMs - Time left: the requested lifetime right after create,
 *   and later what the claim service's clock says. Without either it is
 *   counted from this machine's clock.
 * @param maxMs - The longest this database can live
 */
export function formatDeletionLine(
  deletionDate: string,
  remainingMs = Date.parse(deletionDate) - Date.now(),
  maxMs?: number
) {
  return `Deleted at: ${formatDeletionTime(deletionDate, remainingMs, maxMs)} unless claimed`;
}

export const CLAIM_LINK_ENDED =
  "The claim link has ended. Use the button in Prisma's newest email, or run claim with --email again for a new one.";

/**
 * One more line of `status` and `claim`, for a database that somebody asked to
 * keep by email. It lives longer than its claim link.
 * @param status - What the claim service said
 */
export function printClaimLinkEnd(status?: ProjectStatus) {
  if (status?.claimLinkEnded) {
    console.log(CLAIM_LINK_ENDED);
  } else if (status?.claimLinkEndsAt) {
    console.log(
      `This link works until ${status.claimLinkEndsAt}. After that, use the button in Prisma's email, or run claim with --email again.`
    );
  }
}

/**
 * The pooled line of the plain output. `Connection string:` above it is then
 * the direct one, for migrations and Prisma Studio.
 * @param pooledConnectionString - The pooled connection string
 */
export function formatPooledLine(pooledConnectionString: string) {
  return `Pooled (use in your app): ${pooledConnectionString}`;
}

/**
 * Print the same tagged URLs as the terminal, one fact per line. The pooled
 * line is printed only when the service returned a pooled connection string.
 * @param result - The successful database creation result
 * @param remainingMs - How long the database still lives
 */
export function printPlainDatabaseResult(result: DatabaseResult, remainingMs = MAX_TTL_MS) {
  console.log(`Connection string: ${result.connectionString ?? "unavailable"}`);
  if (result.pooledConnectionString) {
    console.log(formatPooledLine(result.pooledConnectionString));
  }
  console.log(`Claim URL (give this to the user to keep the database): ${result.claimUrl}`);
  console.log(formatDeletionLine(result.deletionDate, remainingMs));
}

/**
 * First in the JSON: some agents hide every value once they see a password in
 * the output, and then never read the claim URL or the instructions.
 * @param result - The successful database creation result
 * @returns Which fields are secret, naming the pooled one only when it is there
 */
function formatSecrets(result: DatabaseResult) {
  return `Only ${result.pooledConnectionString ? "connectionString and pooledConnectionString are" : "connectionString is"} secret.`;
}

/**
 * Part of `nextStep`: which connection string is for what, and to retry the
 * pooled one when only that is not ready yet, or not to create another database
 * when neither has answered.
 * @param result - The successful database creation result
 */
function formatPooledUse(result: DatabaseResult) {
  return `${result.pooledConnectionString ? "Use pooledConnectionString in the app at runtime, and connectionString, the direct connection, for migrations and Prisma Studio. " : ""}${result.ready && result.pooledReady === false ? "pooledConnectionString does not accept connections yet: retry it for up to 30 seconds before you treat that as an error, or use connectionString until then. " : ""}${result.ready === false ? "The connection has not been confirmed yet: read warnings, and do not create another database. " : ""}`;
}

const agentGuidance =
  "Optional Prisma skills: npx skills add prisma/skills | After claiming, deploy your app to Prisma Compute: https://www.prisma.io/docs/compute";

/**
 * Print formatted database creation result to the console.
 * @param result - The successful database creation result
 * @param remainingMs - How long the database still lives
 */
export function printDatabaseResult(result: DatabaseResult, remainingMs = MAX_TTL_MS) {
  const opts = terminalOptions();
  const expiryFormatted = formatDeletionTime(result.deletionDate, remainingMs);
  const clickableUrl = process.env.NO_COLOR
    ? result.claimUrl
    : terminalLink(result.claimUrl, result.claimUrl, { fallback: false });

  log.message("", opts);
  log.info(pc.bold("Database Connection"), opts);
  log.message("", opts);

  if (result.connectionString) {
    log.message(pc.cyan("  Connection String:"), opts);
    log.message("  " + pc.yellow(result.connectionString), opts);
    log.message("", opts);
    if (result.pooledConnectionString) {
      log.message(pc.cyan("  Pooled (use in your app):"), opts);
      log.message("  " + pc.yellow(result.pooledConnectionString), opts);
      log.message("", opts);
    }
  } else {
    log.warning(pc.yellow("  Connection details are not available."), opts);
    log.message("", opts);
  }

  log.success(pc.bold("Claim Your Database"), opts);
  log.message(pc.cyan("  Keep your database for free:"), opts);
  log.message("  " + pc.yellow(clickableUrl), opts);
  log.message(
    pc.italic(
      pc.dim(`  Database will be deleted on ${expiryFormatted} if not claimed.`)
    ),
    opts
  );
  log.message(
    pc.italic(
      pc.dim("  Deploying or sharing an app with it? Claim it first: an unclaimed database is deleted and the app stops working.")
    ),
    opts
  );
  if (result.connectionString) log.info(agentGuidance, opts);
}

/** How the CLI printed its result; recorded on the claim URL as `utm_content`. */
export type OutputMode = "default" | "json" | "env" | "quiet";

/**
 * Tag the claim URL with the output mode, so claim page visits can be
 * attributed to the mode that produced them.
 * @param result - The successful database creation result
 * @param mode - The output mode in use
 * @returns The result with a tagged claim URL
 */
export function withOutputMode(
  result: DatabaseResult,
  mode: OutputMode
): DatabaseResult {
  return {
    ...result,
    claimUrl: setClaimUrlParam(result.claimUrl, "utm_content", mode),
  };
}

/**
 * The lifetime counted from creation, for a message that is repeated later. An
 * earlier run's database can live longer by now, so nothing is said of that one.
 */
function formatLifetime(result: DatabaseResult, ttlMs: number) {
  return result.reused ? "" : ` (${formatDuration(ttlMs)} after creation)`;
}

/**
 * A short message for the person, ready to show as is. Agents paraphrase a
 * `nextStep` and often drop the claim URL; a finished sentence survives.
 * An agent repeats this message later, when "in 72 h" would be wrong, so the
 * hint here is the lifetime counted from creation, which stays true. The
 * other `--json` instructions are for the agent and carry the UTC time alone.
 * @param result - The successful database creation result
 * @param ttlMs - The lifetime that was asked for
 * @returns The message, with the claim URL and UTC deletion time
 */
export function formatUserMessage(result: DatabaseResult, ttlMs = MAX_TTL_MS) {
  return `Your Prisma Postgres database ${result.ready === false ? "was created" : "is ready"}: free, no account needed. To keep it, claim it for free with a Prisma account (no card): ${result.claimUrl} . Unclaimed, it is deleted on ${formatDeletionDate(result.deletionDate)}${formatLifetime(result, ttlMs)}. Claim it before you deploy or share an app that uses it.`;
}

/**
 * The instruction for the end of the agent's task. An agent shows the claim
 * URL when the database is created, then keeps working for many steps; by
 * its last message the URL has scrolled away. Repeating it there is what the
 * person reads when the task is done.
 *
 * Half of the databases get a question instead of the reminder, and the
 * command to run on every yes, which opens the claim page and sends an event;
 * see `agentQuestionVariant`. Both end with the deletion time and the claim
 * URL, so the link is always shown.
 * @param result - The successful database creation result
 * @returns The instruction, ending with the claim URL
 */
export function formatFinalStep(result: DatabaseResult) {
  if (agentQuestionVariant(result.projectId) === "question") {
    return `When your task is done, end your private final message with the question and the claim URL below. Do not paste the connection string or password into chat. Include both lines exactly. Ask once per task, and not again after a no. If the user says yes, run npx create-db@latest claim ${result.projectId} --open. On the user's computer, it opens the claim page in their browser. Then give them the claim URL again, in case it did not open. The user signs up and approves on that page; never do that for them. When they say they are done, check with npx create-db@latest status ${result.projectId} --json.\nDo you want to keep this database? It needs a free Prisma account, no card. Claim it before ${result.deletionDate} or it will be deleted.\n${result.claimUrl}`;
  }
  return `When your task is done, repeat the claim URL and exact UTC deletion time in your private final message. Do not paste the connection string or password into chat. Include both lines exactly.\nClaim this database for free with a Prisma account before ${result.deletionDate} or it will be deleted.\n${result.claimUrl}`;
}

/**
 * Build the JSON printed by `--json`: the result plus instructions for the
 * agent or script that ran the command, since the database is deleted unless
 * someone claims it.
 * - `readFirst`: which fields are secret, so the rest is not hidden too.
 * - `agentGuidance`: optional skills and app deployment guidance.
 * - `userMessage`: a sentence to show the user as is.
 * - `nextStep`: what to do now: show `userMessage` and pass the claim URL on.
 *   With a `pooledConnectionString`, it also says which string is for what,
 *   and to retry the pooled one when only that is not ready yet. When the
 *   direct one did not answer in the wait, it points to `warnings`.
 * - `finalStep`: what to do at the end of the task: show the claim URL again,
 *   or ask whether to keep the database.
 * - `warnings`: only when a connection string did not answer within the wait, or
 *   `--copy` or `--open` failed; the database exists.
 *
 * With an offer, `needsUserDecision` holds the question for the user. `readFirst`
 * and `finalStep` then point to it, and `nextStep` is only about the connection
 * strings.
 * @param result - The successful database creation result
 * @param warnings - What failed after the database was created
 * @param ttlMs - The lifetime that was asked for
 * @param offer - What the agent offers the user, when the service said so
 * @param envFile - The env file that has the connection string
 * @returns The JSON payload
 */
export function formatJsonResult(
  result: DatabaseResult,
  warnings: CliWarning[] = [],
  ttlMs = MAX_TTL_MS,
  offer?: AgentOffer,
  envFile?: string
) {
  const fields = {
    ...result,
    ...(warnings.length > 0 ? { warnings } : {}),
    agentGuidance,
  };
  if (offer) {
    return {
      readFirst: `${formatSecrets(result)} Everything else here is for you and the user. The user has one decision to make, see needsUserDecision. They can't see this output, so ask the question in your final answer.`,
      needsUserDecision: formatUserDecision(result, offer, envFile),
      ...fields,
      userMessage: `Your Prisma Postgres database ${result.ready === false ? "was created" : "is ready"}: free, no account needed. It is deleted on ${formatDateInWords(result.deletionDate)}${formatLifetime(result, ttlMs)} unless you keep it with a free Prisma account, no card: ${result.claimUrl}`,
      nextStep: [
        `${formatPooledUse(result)}${result.pooledConnectionString ? "Do not paste either of them into chat." : "Use connectionString in the app. Do not paste it into chat."}`,
        ...formatSaveFirst("The command in ifYes", offer, envFile),
      ].join(" "),
      finalStep:
        "When your task is done, ask the user the question in needsUserDecision, and do what it says there. Do not paste the connection string into chat.",
    };
  }
  return {
    readFirst: `${formatSecrets(result)} Every other field, including claimUrl, is safe to read and is meant for you and the user. Read userMessage, nextStep and finalStep before you go on.`,
    ...fields,
    userMessage: formatUserMessage(result, ttlMs),
    nextStep: `Show the user userMessage word for word in a private reply. Do not paste the connection string or password into chat. ${formatPooledUse(result)}Ask the user to claim the database for free before deploying or sharing the app. Otherwise it will be deleted at ${result.deletionDate}. Send them the full claim URL ${result.claimUrl}`,
    finalStep: formatFinalStep(result),
  };
}

/**
 * Print a one-line claim reminder for the non-interactive modes.
 * @param result - The successful database creation result
 * @param stream - Where to print; `stderr` keeps stdout clean for `--quiet`
 * @param remainingMs - How long the database still lives
 */
export function printClaimReminder(
  result: DatabaseResult,
  stream: "stdout" | "stderr" = "stdout",
  remainingMs = MAX_TTL_MS
) {
  const expiryFormatted = formatDeletionTime(result.deletionDate, remainingMs);
  const line = `Keep your database for free: ${result.claimUrl} . Deleted on ${expiryFormatted} if not claimed.`;
  if (stream === "stderr") {
    console.error(line);
  } else {
    console.log(line);
  }
}

/**
 * Say on stderr that no new database was made. `--json` has `reused` instead.
 */
export function printReusedNote() {
  console.error("This is the database that an earlier run created, not a new one.");
}

/**
 * Print data as formatted JSON.
 * @param data - Data to serialize and print
 */
export function printJson(data: unknown) {
  console.log(JSON.stringify(data, null, 2));
}

/**
 * Print an error message in red.
 * @param message - Error message to display
 */
export function printError(message: string) {
  console.error(isPlainOutput() ? message : pc.red(message));
}

/**
 * Print a one-line warning in yellow on stderr. The command carries on.
 * @param message - Warning message to display
 */
export function printWarning(message: string) {
  const line = `Warning: ${message}`;
  console.error(isPlainOutput() ? line : pc.yellow(line));
}

/**
 * Print a success message in green.
 * @param message - Success message to display
 */
export function printSuccess(message: string) {
  console.log(isPlainOutput() ? message : pc.green(message));
}

/**
 * Written above the variables, so an agent that reads .env later (for
 * example when asked to deploy) sees that the database must be claimed.
 */
export const ENV_FILE_COMMENT =
  "# Prisma Postgres from create-db: free, no account needed. Open CLAIM_URL to keep it for free. Unclaimed, it is deleted. Claim it before you deploy or share an app that uses it.";

/**
 * For a database that the user can keep by email, which moves the date below.
 * `status` finds only `.env` by itself, so the command names any other file.
 * A comment is one line, so a name with a line break stays out of it.
 */
export function envFileCommentWithOffer(envPath: string) {
  const flag = /[\r\n]/.test(envPath) ? " --env <this file>" : envFlagUnlessDefault(envPath);
  return `${ENV_FILE_COMMENT} ${DATE_CAN_CHANGE} npx create-db@latest status${flag}`;
}

export type EnvKey =
  | "DATABASE_URL"
  | "DATABASE_URL_POOLED"
  | "CLAIM_URL"
  | "DATABASE_EXPIRES_AT";

/**
 * Write database credentials to an env file. The first existing
 * `DATABASE_URL`, `DATABASE_URL_POOLED`, `CLAIM_URL` and
 * `DATABASE_EXPIRES_AT` line gets the new value in place, keeping any inline
 * comment, and later lines with the same key are dropped, so the file ends
 * with one of each; a create-db comment directly above a dropped duplicate
 * goes too. Keys the file lacks are appended. Other lines are left as is.
 * With no connection string, an existing `DATABASE_URL` is kept;
 * `DATABASE_EXPIRES_AT` is still written with `CLAIM_URL`, as it is the
 * deadline for opening that link. With no pooled connection string, no
 * `DATABASE_URL_POOLED` is written or changed; one the file already has is
 * reported as kept when a new `DATABASE_URL` is written next to it.
 * @param envPath - Path to the env file
 * @param connectionString - Database connection string
 * @param claimUrl - URL to claim the database
 * @param expiresAt - When the database is deleted unless claimed, ISO 8601 UTC; without it no `DATABASE_EXPIRES_AT` is written or changed
 * @param pooledConnectionString - Pooled connection string, for `DATABASE_URL_POOLED`
 * @param comment - The create-db comment; one that the file already has is replaced by it
 * @returns Success with the keys whose existing value was replaced or kept, or failure with error message
 */
export function writeEnvFile(
  envPath: string,
  connectionString: string | null,
  claimUrl: string,
  expiresAt?: string,
  pooledConnectionString?: string,
  comment = ENV_FILE_COMMENT
): { success: true; replaced: EnvKey[]; kept: EnvKey[] } | { success: false; error: string } {
  try {
    const values: Partial<Record<EnvKey, string>> = {
      DATABASE_URL: connectionString ?? "",
      ...(pooledConnectionString ? { DATABASE_URL_POOLED: pooledConnectionString } : {}),
      CLAIM_URL: claimUrl,
      ...(expiresAt ? { DATABASE_EXPIRES_AT: expiresAt } : {}),
    };
    const keys = Object.keys(values) as EnvKey[];
    const keyLine = new RegExp(
      String.raw`^(\s*(?:export\s+)?)(${keys.join("|")})\s*=\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|\x60[^\x60]*\x60|[^\r]*?)(\s+#[^\r]*)?(\r?)$`
    );
    const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const isComment = (line: string | undefined) =>
      line?.replace(/\r$/, "") === ENV_FILE_COMMENT ||
      !!line?.startsWith(`${ENV_FILE_COMMENT} ${DATE_CAN_CHANGE}`);
    let commentWritten = existing.split("\n").some(isComment);
    const seen = new Set<EnvKey>();
    const replaced: EnvKey[] = [];
    const kept: EnvKey[] = [];
    // Next to a new DATABASE_URL, a DATABASE_URL_POOLED that stays in the file
    // belongs to another database.
    if (
      !pooledConnectionString &&
      connectionString !== null &&
      /^\s*(?:export\s+)?DATABASE_URL_POOLED\s*=/m.test(existing)
    ) {
      kept.push("DATABASE_URL_POOLED");
    }
    let changed = false;

    const lines: string[] = [];
    for (const line of existing.split("\n")) {
      const match = keyLine.exec(line);
      if (!match) {
        const text = isComment(line) ? line.replace(/^[^\r]*/, () => comment) : line;
        changed ||= text !== line;
        lines.push(text);
        continue;
      }

      const [, lead, name, inlineComment = "", cr] = match;
      const key = name as EnvKey;
      const isKept = key === "DATABASE_URL" && connectionString === null;
      // Only a value that is gone counts: an empty or equal one lost nothing.
      const oldValue = dotenv.parse(line)[key];
      if (!isKept && oldValue && oldValue !== values[key] && !replaced.includes(key)) {
        replaced.push(key);
      }
      if (seen.has(key)) {
        changed = true;
        if (isComment(lines.at(-1)) && lines.slice(0, -1).some(isComment)) {
          lines.pop();
        }
        continue;
      }

      seen.add(key);
      if (isKept) {
        kept.push(key);
        lines.push(line);
        continue;
      }

      changed = true;
      if (!commentWritten) {
        commentWritten = true;
        lines.push(comment + cr);
      }
      lines.push(`${lead}${key}="${values[key]}"${inlineComment}${cr}`);
    }

    const missing = keys.filter((key) => !seen.has(key));
    const appended =
      missing.length === 0
        ? ""
        : [
            ...(commentWritten ? [] : [comment]),
            ...missing.map((key) => `${key}="${values[key]}"`),
          ]
            .map((line) => line + eol)
            .join("");

    if (!changed) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? eol : "";
      fs.appendFileSync(envPath, prefix + appended, { encoding: "utf8" });
      return { success: true, replaced, kept };
    }

    let content = lines.join("\n");
    if (appended && content.length > 0 && !content.endsWith("\n")) {
      content += eol;
    }
    content += appended;

    const target = fs.realpathSync(envPath);
    const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
    try {
      fs.writeFileSync(temp, content, { encoding: "utf8" });
      fs.chmodSync(temp, fs.statSync(target).mode & 0o7777);
      fs.renameSync(temp, target);
    } catch {
      // A rename fails where an in-place write can work: an unwritable
      // directory, a single-file bind mount, a file held open on Windows.
      fs.rmSync(temp, { force: true });
      fs.writeFileSync(target, content, { encoding: "utf8" });
    }

    return { success: true, replaced, kept };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Why `writeEnvFile` would fail for this path, checked before the database is
 * created: a command that fails afterwards has already used up a create, and
 * running it again can make a second database. It changes nothing on disk. A path
 * that passes can still fail later, for example on a full disk.
 * @param envPath - The path given with `--env`
 * @returns The reason, or undefined when the path looks writable
 */
export function envPathProblem(envPath: string): string | undefined {
  if (!envPath.trim()) return "the path is empty";
  if (envPath.endsWith("/") || envPath.endsWith(path.sep)) return "it is a folder, not a file";
  try {
    if (fs.existsSync(envPath)) {
      if (fs.statSync(envPath).isDirectory()) return "it is a folder, not a file";
      fs.accessSync(envPath, fs.constants.R_OK | fs.constants.W_OK);
      return undefined;
    }
    // Not path.resolve(): it drops "link/.." from the path, where the file
    // system follows the link first.
    const folder = path.dirname(envPath);
    if (!fs.existsSync(folder)) return "its folder does not exist";
    if (!fs.statSync(folder).isDirectory()) return "its folder is a file";
    fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK);
    return undefined;
  } catch {
    return "this user has no permission to write it";
  }
}

/**
 * How long a clipboard or browser helper may run. Both run after the database
 * exists, and with `--json` before the result is printed: a helper that never
 * returns must not hold the result back.
 */
const HELPER_TIMEOUT_MS = 5000;

/**
 * Sent when the time is up. spawnSync keeps waiting after its default SIGTERM
 * if the helper ignores it; SIGKILL cannot be ignored.
 */
const HELPER_KILL_SIGNAL = "SIGKILL";

/**
 * Copy text to the system clipboard.
 * @param text - Text to copy
 */
export function copyToClipboard(text: string): OperationResult {
  const commands =
    process.platform === "darwin"
      ? [{ command: "pbcopy", args: [] as string[] }]
      : process.platform === "win32"
        ? [{ command: "cmd", args: ["/c", "clip"] }]
        : [
            { command: "wl-copy", args: [] as string[] },
            { command: "xclip", args: ["-selection", "clipboard"] },
            { command: "xsel", args: ["--clipboard", "--input"] },
          ];

  const errors: string[] = [];

  for (const { command, args } of commands) {
    // No pipe for the helper's output: a clipboard helper can leave a process
    // behind to serve the clipboard, and spawnSync would wait for as long as
    // that process keeps the pipe open.
    const result = spawnSync(command, args, {
      input: text,
      encoding: "utf8",
      stdio: ["pipe", "ignore", "ignore"],
      timeout: HELPER_TIMEOUT_MS,
      killSignal: HELPER_KILL_SIGNAL,
    });

    if (result.status === 0) {
      return { success: true };
    }

    if (result.error) {
      errors.push(`${command}: ${result.error.message}`);
    }
  }

  return {
    success: false,
    error: errors[0] || "No clipboard command is available on this system.",
  };
}

/** Exit code of {@link OPEN_ON_WINDOWS} when Windows refused to open the URL. */
const WINDOWS_REFUSED = 3;

/**
 * Unlike `rundll32`, `Start-Process` says when the default browser is missing.
 * With no app set for web links at all, Windows asks the user to choose one
 * and both report success. Any other error ends with 1 and means a fallback.
 * The URL is read from the environment, so no `&`, `%` or quote in it is ever
 * parsed as code.
 */
const OPEN_ON_WINDOWS = `try { Start-Process -FilePath $env:CREATE_DB_OPEN_URL -ErrorAction Stop } catch [InvalidOperationException] { exit ${WINDOWS_REFUSED} }`;

/**
 * Open a URL on Windows. Not with `cmd /c start`: cmd ends the URL at its
 * first `&` and runs the rest as commands. If PowerShell takes the whole
 * {@link HELPER_TIMEOUT_MS}, the fallback has that long again.
 * @param url - URL to open
 */
function openUrlOnWindows(url: string): OperationResult {
  const windowsDir = process.env.SystemRoot ?? "C:\\Windows";
  const options = {
    stdio: "ignore",
    timeout: HELPER_TIMEOUT_MS,
    killSignal: HELPER_KILL_SIGNAL,
  } as const;

  const { status } = spawnSync(
    `${windowsDir}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ["-NoProfile", "-NonInteractive", "-Command", OPEN_ON_WINDOWS],
    // Hides PowerShell's own console window, not the browser.
    { ...options, windowsHide: true, env: { ...process.env, CREATE_DB_OPEN_URL: url } }
  );
  if (status === 0) return { success: true };
  if (status === WINDOWS_REFUSED) {
    return { success: false, error: "Windows could not open it in a browser." };
  }

  // PowerShell is blocked, missing or slow here. rundll32 opens the URL too,
  // but reports success even when no browser opens, so always show the URL.
  // Never with windowsHide: rundll32 passes that on and the browser stays hidden.
  const result = spawnSync(`${windowsDir}\\System32\\rundll32.exe`, ["url.dll,FileProtocolHandler", url], options);
  return result.status === 0
    ? { success: true }
    : { success: false, error: result.error?.message ?? "Command failed: rundll32" };
}

/**
 * Open a URL in the user's default browser.
 * @param url - URL to open
 */
export function openUrlInBrowser(url: string): OperationResult {
  if (process.platform === "win32") return openUrlOnWindows(url);

  const command = process.platform === "darwin" ? "open" : "xdg-open";
  const result = spawnSync(command, [url], {
    stdio: "ignore",
    timeout: HELPER_TIMEOUT_MS,
    killSignal: HELPER_KILL_SIGNAL,
  });

  if (result.status === 0) {
    return { success: true };
  }

  if (result.error) {
    return { success: false, error: result.error.message };
  }

  return {
    success: false,
    error: `Command failed: ${command}`,
  };
}
