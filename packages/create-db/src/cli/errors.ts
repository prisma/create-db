import type { CreateKey } from "../core/create-key.js";
import type { WaitResult } from "../core/readiness.js";
import { RegionSchema, type DatabaseError } from "../types.js";
import { ENV_IS_A_FILE, isUrl } from "../utils/env-utils.js";
import { TTL_ALLOWED_VALUES_TEXT } from "../utils/ttl.js";

/**
 * The `error` values `--json` can print. An agent decides what to do from
 * `error` and `retryable`, and shows `hint` to the person when it has one.
 * `claim` with `--email` or `--code` has more of them; see `KeepError`.
 */
export type CliErrorCode =
  | "invalid_project_id"
  | "no_claim_url"
  | "invalid_flag"
  | "invalid_region"
  | "invalid_ttl"
  | "invalid_idempotency_key"
  | "idempotency_unsupported"
  | "interactive_needs_tty"
  | "service_unreachable"
  | "rate_limited"
  | "api_error"
  | "no_connection_string"
  | "unexpected_error";

/** The one JSON object printed on stdout when a command fails with `--json`. */
export interface CliJsonError {
  success: false;
  error: CliErrorCode;
  message: string;
  retryable: boolean;
  hint?: string;
  status?: number;
  retryAfterSeconds?: number;
  rateLimitInfo?: DatabaseError["rateLimitInfo"];
  /** How many more wrong codes `claim --code` takes. */
  attemptsLeft?: number;
  /** Next to a hint that names the claim link. */
  claimUrl?: string;
}

/**
 * The `code` values in `warnings`: of a successful `create --json`, and
 * `status_check_failed` and `deletion_date_unknown` of `status --json` without
 * a project id.
 */
export type CliWarningCode =
  | "clipboard_unavailable"
  | "browser_open_failed"
  | "database_not_ready"
  | "pooled_not_ready"
  | "database_unreachable"
  | "database_wait_interrupted"
  | "status_check_failed"
  | "deletion_date_unknown";

/**
 * A step that failed while the command still exits with 0: after the database
 * was created, where a retry would create another database, or the state
 * check of `status` without a project id, which still prints the claim link.
 */
export interface CliWarning {
  code: CliWarningCode;
  message: string;
}

const REGION_IDS = RegionSchema.options;

export const HINTS = {
  invalid_claim_url:
    "Correct CLAIM_DB_WORKER_URL or unset it to use the default claim service.",
  invalid_project_id:
    "Use the projectId that create-db printed, such as proj_abc123.",
  no_claim_url:
    "Pass the project id: npx create-db@latest status <projectId>. Or name the env file that has CLAIM_URL: npx create-db@latest status --env <file>. Only if you have no database yet, create one: npx create-db@latest --env .env",
  no_saved_claim_link:
    "Pass the project id: npx create-db@latest claim <projectId>. Or run this in the folder whose .env has CLAIM_URL.",
  claim_link_in_env_file:
    "To get the claim link from an env file, run npx create-db@latest status --env <file>.",
  invalid_flag: "Run create-db --help to see the flags.",
  invalid_claim_flag: "Run create-db claim --help to see the flags.",
  invalid_region: `Use one of: ${REGION_IDS.join(", ")}. Or leave out --region to use the nearest one.`,
  invalid_ttl: `Leave out --ttl to keep the database for 72h, the longest time. Allowed values are ${TTL_ALLOWED_VALUES_TEXT}.`,
  interactive_needs_tty:
    "Run without --interactive and pass --region instead, for example --region us-east-1.",
  service_unreachable:
    "Check the internet connection and https://www.prisma-status.com/, then retry.",
  no_answer:
    "Run the command again to get a new database. If the first one exists, it is deleted by itself, as nobody can claim it.",
  no_answer_key_kept:
    "Run the command again in this folder within an hour of the first run, best after a minute. If the service has the database, you get that one, otherwise a new one.",
  no_answer_explicit_key:
    "Run the same command again with the same key and --region <region>, best after a minute. If the service has the database, you get that one, otherwise a new one.",
  rate_limited: "Wait and retry. Reuse a database you already created if you can.",
  api_error_retryable: "Retry in a few seconds.",
  api_error_client:
    "Running the same command again will fail the same way. Check the message, or report it at https://github.com/prisma/create-db/issues.",
  unexpected_error:
    "Report it at https://github.com/prisma/create-db/issues with the message.",
  no_connection_string:
    "Use claimUrl to claim this database and get its connection string. Running create-db again creates another database.",
  no_connection_string_key_kept:
    "Run create-db again in this folder within an hour of the first run to get a connection string for this database, or use claimUrl to claim it.",
  no_connection_string_explicit_key:
    "Run the same command again with the same key and --region <region> to get a connection string for this database, or use claimUrl to claim it.",
  invalid_idempotency_key:
    "Use the output of uuidgen, save it, and pass the same key again only to get the same database. Or leave the key out.",
  idempotency_unsupported:
    "Leave out --idempotency-key and CREATE_DB_IDEMPOTENCY_KEY to create a database without a key.",
} as const;

/** What to do when the service refuses an explicit key, by the name of its error. */
const REFUSED_KEY_HINTS = new Map<unknown, string>([
  ["invalid_idempotency_key", HINTS.invalid_idempotency_key],
  [
    "database_gone",
    "The database of this key was claimed or deleted. For another database use a new key, such as the output of uuidgen.",
  ],
  [
    "no_more_credentials",
    "Use a connection string you already have for this database. For another database use a new key, such as the output of uuidgen.",
  ],
  [
    "idempotency_key_mismatch",
    "Pass the same --region and --ttl as in the first run with this key. Without --region, the nearest region is used, and that can change. For another database use a new key, such as the output of uuidgen.",
  ],
]);

/** Refusals that pass with time. */
const PASSING_STATUSES = new Set([408, 409, 429]);

/** A failure with a known `--json` error code, thrown inside a command. */
export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly retryable: boolean;
  readonly hint?: string;

  constructor(
    code: CliErrorCode,
    message: string,
    options: { retryable?: boolean; hint?: string } = {}
  ) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.hint = options.hint;
  }

  toJson(): CliJsonError {
    return {
      success: false,
      error: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.hint ? { hint: this.hint } : {}),
    };
  }
}

/**
 * Node.js uses the proxy of the environment only when told to, so the command
 * can fail where npx and curl work. The versions are the ones the Node.js
 * documentation names for NODE_USE_ENV_PROXY.
 */
export function proxyHint(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: string[] = process.execArgv
): string | undefined {
  const hasProxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  const isUsed =
    env.NODE_USE_ENV_PROXY === "1" ||
    [...execArgv, ...(env.NODE_OPTIONS ?? "").split(/\s+/)].includes("--use-env-proxy");
  return hasProxy && !isUsed
    ? "A proxy is set in the environment: with Node.js 22.21+ or 24+, run the command with NODE_USE_ENV_PROXY=1."
    : undefined;
}

/** What to do when a service can't be reached. */
export function serviceUnreachableHint(): string {
  return [HINTS.service_unreachable, proxyHint()].filter(Boolean).join(" ");
}

export function serviceUnreachableError(): CliError {
  return new CliError(
    "service_unreachable",
    "Cannot reach the Prisma Postgres API server.",
    { retryable: true, hint: serviceUnreachableHint() }
  );
}

/**
 * A hint for an explicit key, with the region of this run. Without `--region`,
 * the next run asks for the nearest one again, and that can be another one.
 */
function withRegion(hint: string, { region }: CreateKey): string {
  return hint.replace("<region>", region);
}

/** What running the command again does when nobody can say whether a database exists. */
function noAnswerHint(key?: CreateKey): string {
  if (key?.isKept) return HINTS.no_answer_key_kept;
  return key?.source === "explicit"
    ? withRegion(HINTS.no_answer_explicit_key, key)
    : HINTS.no_answer;
}

/**
 * The create request went out and no usable answer came back, so nobody can say
 * whether a database exists.
 * @param status - The HTTP status, when the service did answer
 * @param key - The key of the request, if it had one
 */
export function noAnswerError(cause?: unknown, status?: number, key?: CreateKey): CliError {
  const error = new CliError(
    status === undefined ? "service_unreachable" : "api_error",
    `The create request was sent, but its result is not known${status === undefined ? "" : ` (HTTP ${status})`}. A database may have been created.`,
    {
      retryable: true,
      hint: noAnswerHint(key),
    }
  );
  error.cause = cause;
  return error;
}

export function interactiveNeedsTtyError(json = true): CliError {
  return new CliError(
    "interactive_needs_tty",
    json
      ? "--interactive needs a terminal to choose a region, and none is attached."
      : "--interactive needs a terminal. Pass --region <id> instead (see `create-db regions`)",
    { hint: HINTS.interactive_needs_tty }
  );
}

/** `--env` names a path that can't be written; found before the create request. */
export function envPathError(envPath: string, problem: string): CliError {
  const message = isUrl(envPath)
    ? ENV_IS_A_FILE
    : `Cannot write to ${envPath.trim() ? envPath : '""'} (--env): ${problem}.`;
  return new CliError(
    "invalid_flag",
    `${message} No database was created.`,
    { hint: "Use the path of a file that you can write to, in a folder that exists." }
  );
}

/** The key given with `--idempotency-key` or in the environment can't be used. Never names it. */
export function invalidIdempotencyKeyError(source: string): CliError {
  return new CliError(
    "invalid_idempotency_key",
    `${source} is not a version 4 UUID. No database was created.`,
    { hint: HINTS.invalid_idempotency_key }
  );
}

export function idempotencyUnsupportedError(): CliError {
  return new CliError(
    "idempotency_unsupported",
    "The create service does not support idempotency keys. No database was created.",
    { hint: HINTS.idempotency_unsupported }
  );
}

/** @param key - The key of the create request, if it had one */
export function noConnectionStringError(key?: CreateKey): CliError {
  const explicitKey = key?.source === "explicit" ? key : undefined;
  return new CliError(
    "no_connection_string",
    "The database was created but the service returned no connection string.",
    // The database exists. Without a key for the next attempt, that would
    // create a second one.
    {
      retryable: explicitKey !== undefined || key?.isKept === true,
      hint: explicitKey
        ? withRegion(HINTS.no_connection_string_explicit_key, explicitKey)
        : key?.isKept
          ? HINTS.no_connection_string_key_kept
          : HINTS.no_connection_string,
    }
  );
}

/**
 * Said on stderr when the output without `--json` has no connection string.
 * @param key - The key of the create request, if it had one
 * @param isFailure - Whether the command exits with 1. Only then is a saved key
 *   kept, and running the command again gives the same database.
 */
export function missingConnectionStringText(
  key: CreateKey | undefined,
  isFailure: boolean
): string {
  const nextKey = isFailure || key?.source === "explicit" ? key : undefined;
  const { message, hint } = noConnectionStringError(nextKey);
  return `${message} ${hint?.replace("claimUrl", "the claim URL")}`;
}

/**
 * `--copy` failed. The text is fixed: a clipboard helper's own output is
 * never shown, and neither is the connection string.
 * @param source - Where the connection string can still be read
 */
export function clipboardWarning(source: string): CliWarning {
  return {
    code: "clipboard_unavailable",
    message: `Could not copy the connection string to the clipboard. The database was created; use ${source}.`,
  };
}

/**
 * `--open` failed. The text is fixed: the browser helper's own output is
 * never shown, and neither is the claim URL.
 * @param source - Where the claim URL can still be read
 */
export function browserWarning(source: string): CliWarning {
  return {
    code: "browser_open_failed",
    message: `Could not open the claim URL in the browser. The database was created; open ${source}.`,
  };
}

/** "30 s", or "500 ms" for a limit under a second. */
function formatWaitCap(capMs: number): string {
  return capMs >= 1000 ? `${Math.round(capMs / 1000)} s` : `${capMs} ms`;
}

/**
 * The wait for the new database ended without an answered query. The
 * database exists, so the command says what to do instead of creating
 * another one, and still exits with 0 unless a signal stopped the wait. The
 * text names a host and an error code at most, never a connection string.
 * @param wait - How the wait ended
 * @param hosts - `host:port` of the direct and the pooled connection string
 * @returns One warning, or none when every connection string answered
 */
export function readinessWarning(
  wait: WaitResult,
  hosts: { direct?: string; pooled?: string } = {}
): CliWarning | undefined {
  const unreachable = (host: string | undefined, code: string | undefined, rest: string) =>
    `Could not reach ${host ?? "the database host"} from this machine${code ? ` (${code})` : ""}, ${rest}`;
  const cap = formatWaitCap(wait.capMs);
  // Only say the direct connection string answered when it was checked and did.
  const directAnswered = wait.direct.outcome === "ready";

  // Said first: it is why the command returned, whatever else was found.
  if (wait.direct.outcome === "interrupted" || wait.pooled?.outcome === "interrupted") {
    return {
      code: "database_wait_interrupted",
      message: directAnswered
        ? "The wait was stopped before the pooled connection string accepted a connection; the direct one did. Retry it in a few seconds, or use the direct connection string until then."
        : "The wait was stopped before the database accepted a connection. It was created and may need a few more seconds: retry the connection instead of creating another database.",
    };
  }
  if (wait.pooled?.outcome === "pending") {
    return {
      code: "pooled_not_ready",
      message:
        "The pooled connection string does not accept connections yet; the direct one does. It usually needs up to 20 more seconds: retry it, or use the direct connection string until then. Do not create another database.",
    };
  }
  if (wait.direct.outcome === "timeout") {
    return {
      code: "database_not_ready",
      message: `The database was created but did not accept a connection within ${cap}. It may need a few more seconds: retry the connection instead of creating another database.`,
    };
  }
  if (wait.direct.outcome === "unreachable") {
    return {
      code: "database_unreachable",
      message: unreachable(
        hosts.direct,
        wait.direct.lastFailure,
        "so the database was not checked. It was created: if this network blocks that port, connect from one that allows it."
      ),
    };
  }
  if (wait.pooled?.outcome === "timeout") {
    return {
      code: "database_not_ready",
      message: directAnswered
        ? `The pooled connection string did not accept a connection within ${cap}; the direct one did. Retry it in a few seconds, or use the direct connection string until then.`
        : `The pooled connection string did not accept a connection within ${cap}. It may need a few more seconds: retry the connection instead of creating another database.`,
    };
  }
  if (wait.pooled?.outcome === "unreachable") {
    return {
      code: "database_unreachable",
      message: unreachable(
        hosts.pooled,
        wait.pooled.lastFailure,
        directAnswered
          ? "so the pooled connection string was not checked. The direct one answered."
          : "so the pooled connection string was not checked. The database was created: if this network blocks that port, connect from one that allows it."
      ),
    };
  }
  return undefined;
}

/**
 * Map a failed create request to its `--json` error. Fields the CLI printed
 * before (`message`, `status`, `rateLimitInfo`) are kept.
 * @param key - The key of the request, if it had one
 */
export function databaseErrorToJson(err: DatabaseError, key?: CreateKey): CliJsonError {
  if (
    err.status === 429 ||
    (err.status === undefined && /^rate_limit(ed|_exceeded)$/i.test(err.error))
  ) {
    // Only the service knows when to retry; when it sends no time, say none.
    const retryAfterMs = err.rateLimitInfo?.retryAfterMs;
    return {
      success: false,
      error: "rate_limited",
      message: err.message,
      retryable: true,
      hint: HINTS.rate_limited,
      status: err.status ?? 429,
      ...(typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? { retryAfterSeconds: Math.ceil(retryAfterMs / 1000) }
        : {}),
      ...(err.rateLimitInfo ? { rateLimitInfo: err.rateLimitInfo } : {}),
    };
  }

  if (err.error === "invalid_claim_url" && err.status === undefined) {
    return {
      success: false,
      error: "api_error",
      message: err.message,
      retryable: false,
      hint: HINTS.invalid_claim_url,
    };
  }

  const refusedHint = REFUSED_KEY_HINTS.get(err.details);
  // The service can have made a database when its answer is a success that can't
  // be used, or a 408, which a server in between can send. The key finds it.
  const canFindDatabase =
    key !== undefined && err.status !== undefined && (err.status < 400 || err.status === 408);
  // A 5xx, or no status at all (a broken response), may pass on a retry, and so
  // do some refusals, unless the service refused the key itself.
  const retryable =
    err.status === undefined ||
    err.status >= 500 ||
    ((canFindDatabase || PASSING_STATUSES.has(err.status)) && !refusedHint);
  const retryHint = canFindDatabase ? noAnswerHint(key) : HINTS.api_error_retryable;
  return {
    success: false,
    error: "api_error",
    message: err.message,
    retryable,
    hint: refusedHint ?? (retryable ? retryHint : HINTS.api_error_client),
    ...(err.status !== undefined ? { status: err.status } : {}),
    // Kept from the service error printed before this change.
    ...(err.raw !== undefined ? { raw: err.raw } : {}),
    ...(err.details !== undefined ? { details: err.details } : {}),
  };
}

/**
 * What to do after a failed create, for the output without `--json`: the
 * hint, and when to retry if the service said so.
 * @param key - The key of the request, if it had one
 */
export function databaseErrorAdvice(error: DatabaseError, key?: CreateKey): string {
  const { hint, retryAfterSeconds } = databaseErrorToJson(error, key);
  return [hint, retryAfterSeconds && `Retry after ${retryAfterSeconds} s.`]
    .filter(Boolean)
    .join("\n");
}

/** A connection string: a URL, `user:password@host`, or `host=... password=...`. */
const CONNECTION_STRING = /:\/\/|:\S*@|password\s*=/i;

/** The values in the arguments that can be a connection string, as the parser repeats them. */
function connectionStrings(args: string[]): string[] {
  return args
    .map((arg) => /^(?:--[\w-]+=|-\w)([^]*)$/.exec(arg)?.[1] ?? arg)
    .filter((value) => CONNECTION_STRING.test(value))
    .sort((a, b) => b.length - a.length);
}

/**
 * Remove what can be a secret from a message of the CLI parser: an argument
 * that can be a connection string, any UUID, which can be an idempotency key,
 * and the value of an unknown option, such as a misspelled one.
 * @param args - The arguments of this run. The message is not searched for
 * connection strings, as their own quotes would hide where they end.
 */
export function withoutKeys(message: string, args: string[]): string {
  return connectionStrings(args)
    .reduce((text, value) => text.replaceAll(value, "<hidden>"), message)
    .replace(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/gi, "<hidden>")
    .replace(/(unknown option '-[^'=]*)=.*/, "$1'");
}

const EXAMPLE_VALUES: Record<string, string> = {
  "--env": ".env",
  "--region": "us-east-1",
  "--user-agent": "my-agent/1.0",
  // Not a key, as people would copy it, and not uuidgen, which makes another one in every run.
  "--idempotency-key": '"$(cat .create-db-key)"',
  "--email": "user@example.com",
  "--code": "123456",
};

/**
 * The parser reads a flag without its value as `true` and complains about the
 * type, on one line for each such flag.
 */
function withMissingValue(message: string): string {
  return message.replace(
    /^(error: )?option '(?:-\w, )?(--env|--region|--user-agent|--idempotency-key|--email|--code) [^']*' argument 'true' is invalid\.[^\n]*/gm,
    (_, prefix = "", flag: string) =>
      `${prefix}${flag} needs a value, for example ${flag} ${EXAMPLE_VALUES[flag]}`
  );
}

/** The parser reads `-cj` as `-c` with the value `j`. */
function joinedFlagsHint(message: string): string | undefined {
  const [, first, rest] =
    /^(?:error: )?option '(-\w), --[\w-]+' argument '([rijetcqou]+)' is invalid\. Invalid input: expected boolean, received string/.exec(
      message
    ) ?? [];
  return first && rest
    ? `Write short flags separately: ${[first, ...[...rest].map((flag) => `-${flag}`)].join(" ")}`
    : undefined;
}

/** An argument error of the CLI parser as printed without `--json`. The usage text can follow it. */
export function plainArgumentError(message: string): string {
  const hint = joinedFlagsHint(message);
  const [first, ...rest] = withMissingValue(message).split("\n");
  return [first, ...(hint ? [hint] : []), ...rest].join("\n");
}

/**
 * Turn an argument error from the CLI parser into a `--json` error. The parser
 * names the option in its message, for example
 * `option '-r, --region [value]' argument 'mars-1' is invalid`.
 * @param command - The command that was run
 */
export function argumentErrorToJson(message: string, command?: string): CliJsonError {
  // Match only the option declaration. Unknown flags can include a real
  // option name in a suggestion, and arguments can contain flag names too.
  const option = /^option '(?:-\w, )?(--[\w-]+)(?=[ '])/.exec(message)?.[1];
  let code: CliErrorCode = "invalid_flag";
  if (option === "--region") code = "invalid_region";
  else if (option === "--ttl") code = "invalid_ttl";
  // These commands have flags of their own. The other help is the one of `create`.
  const hasOwnHelp = /^(claim|regions|status)$/.test(command ?? "");

  return {
    success: false,
    error: code,
    // The TTL message ends with a list of examples for people; the hint has one.
    message: withMissingValue(message).split(/\n\s*\n/)[0]!.trim(),
    retryable: false,
    hint:
      joinedFlagsHint(message) ??
      (code === "invalid_flag" && hasOwnHelp
        ? `Run create-db ${command} --help to see the flags.`
        : HINTS[code]),
  };
}

/** Whether an error means the service could not be reached at all. */
export function isNetworkError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  // The time limit of a request: see regions.ts.
  if (cause.name === "TimeoutError") return true;
  // fetch() rejects with a TypeError ("fetch failed") whose cause carries the
  // system error code.
  const code = (cause as { cause?: { code?: string } }).cause?.code;
  return (
    (cause.name === "TypeError" && /fetch failed/i.test(cause.message)) ||
    (typeof code === "string" &&
      /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_)/.test(code))
  );
}

/** The error and its causes, outermost first: trpc-cli and oRPC wrap what a command throws. */
function causeChain(cause: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = cause;
  while (current !== undefined && current !== null && chain.length < 10) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

/**
 * Remove `user:password@` from URLs in an error's message. fetch() names the
 * URL when it refuses one with credentials, and the hint asks people to
 * report the message. Everything up to the last `@` before the path goes: a
 * user name can contain `@` itself.
 */
function withoutUrlCredentials(message: string): string {
  return message.replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/\\?#]*@/gi, "$1");
}

/** Map anything a command threw to a `--json` error. */
export function toCliJsonError(cause: unknown): CliJsonError {
  const chain = causeChain(cause);
  const cliError = chain.find((c): c is CliError => c instanceof CliError);
  if (cliError) return cliError.toJson();
  if (chain.some(isNetworkError)) return serviceUnreachableError().toJson();

  const innermost = chain[chain.length - 1] ?? cause;
  const message = withoutUrlCredentials(
    innermost instanceof Error ? innermost.message : String(innermost)
  );
  const status = chain
    .map((c) => (c as { status?: unknown }).status)
    .find((s): s is number => typeof s === "number" && s >= 400);
  if (status !== undefined) {
    return databaseErrorToJson({ success: false, error: "api_error", message, status });
  }
  return {
    success: false,
    error: "unexpected_error",
    message,
    retryable: false,
    hint: HINTS.unexpected_error,
  };
}
