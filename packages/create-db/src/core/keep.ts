import { createHmac } from "crypto";
import { z } from "zod";

import { version } from "../../package.json";
import type { CliJsonError } from "../cli/errors.js";
import { agentName } from "../utils/agent-env.js";
import { isTelemetryEnabled } from "../utils/analytics.js";
import { parseDeletionDate } from "../utils/deletion-time.js";
import { readEnvFile } from "../utils/env-utils.js";

/**
 * The two calls behind `create-db claim` with `--email` and `--code`: the
 * create service emails the user a code, and with that code it moves the
 * database into their Prisma account. It only does so for a caller that has
 * the connection string of the database, see {@link keepProof}.
 */

const DATABASE_HOSTS = ["db.prisma.io", "pooled.db.prisma.io"];
const CONNECTION_STRING_NAMES = [
  "DATABASE_URL",
  "DATABASE_URL_POOLED",
  "DIRECT_URL",
  "POSTGRES_URL",
];
/** The most the service takes in one call. */
export const MAX_PROOFS = 5;

/**
 * Shows that the caller has the connection string, without sending it. The
 * service makes the same proof, in apps/create-db-worker/src/keep-proof.ts.
 */
export function keepProof(password: string, projectId: string): string {
  return createHmac("sha256", password)
    .update(`create-db keep v1:${projectId.replace(/^proj_/, "")}`)
    .digest("base64url");
}

/** Only for a Prisma Postgres host: the password of another database is never used. */
function databasePassword(connectionString: string | undefined): string | undefined {
  try {
    const { hostname, password } = new URL(connectionString ?? "");
    return DATABASE_HOSTS.includes(hostname)
      ? decodeURIComponent(password) || undefined
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One proof for each different password in the files and in the environment.
 * Which of them belongs to the project is for the service to say.
 * @returns The proofs, and the files that are missing or can't be read
 */
export function findProofs(
  projectId: string,
  files: string[]
): { proofs: string[]; unread: string[] } {
  const variables = files.map((file) => readEnvFile(file)?.variables);
  const passwords = [...variables, process.env]
    .flatMap((from) => CONNECTION_STRING_NAMES.map((name) => databasePassword(from?.[name])))
    .filter((password) => password !== undefined);
  return {
    proofs: [...new Set(passwords)].map((password) => keepProof(password, projectId)),
    unread: files.filter((_, i) => !variables[i]),
  };
}

const UtcTime = z.string().refine((value) => parseDeletionDate(value) !== undefined);
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);

const CodeSentAnswer = z.object({
  success: z.literal(true),
  state: z.literal("code_sent"),
  projectId: Id,
  /** When the database is deleted unless the user finishes with the code or the button. */
  deletionDate: UtcTime,
  /** When the public claim link stops working. */
  claimLinkEndsAt: UtcTime.optional().catch(undefined),
  codeExpiresAt: UtcTime.optional().catch(undefined),
});
export type CodeSent = z.infer<typeof CodeSentAnswer>;

const KeptAnswer = z.object({
  success: z.literal(true),
  state: z.literal("kept"),
  projectId: Id,
  workspaceId: Id.optional().catch(undefined),
  databaseId: Id.optional().catch(undefined),
});
export type Kept = z.infer<typeof KeptAnswer>;

const ErrorAnswer = z.object({
  success: z.literal(false),
  error: z.string().regex(/^[a-z_]+$/),
  message: z.string().min(1),
  retryable: z.boolean().catch(false),
  hint: z.string().optional().catch(undefined),
  retryAfterSeconds: z.number().optional().catch(undefined),
  attemptsLeft: z.number().optional().catch(undefined),
});

/** In the shape of every `--json` error. The service can use a name that this version doesn't know. */
export type KeepError = Omit<CliJsonError, "error"> & { error: string };

const CLAIM_LINK =
  "give the user the claim link. If it has ended, the button in the newest email from Prisma still works.";

/**
 * What the command says without the service, in the service's own words; see
 * apps/create-db-worker/src/keep/contract.ts.
 */
const OWN_ERRORS = {
  invalid_email: {
    message: "This email address can't be used.",
    retryable: false,
    hint: "Check it with the user, or ask for another one.",
  },
  invalid_code: {
    message: "A code has six digits.",
    retryable: false,
    hint: "Ask the user for the code in the newest email from Prisma.",
  },
  not_available: {
    message: "Keeping a database by email isn't available right now.",
    retryable: false,
    hint: `Instead, ${CLAIM_LINK}`,
  },
  service_unreachable: {
    message: "Prisma didn't answer.",
    retryable: true,
    hint: `Run the same command again in a minute. If it still fails, ${CLAIM_LINK}`,
    retryAfterSeconds: 60,
  },
};

export function keepError(error: keyof typeof OWN_ERRORS): KeepError {
  return { success: false, error, ...OWN_ERRORS[error] };
}

/**
 * The service never got a call: without a proof it would refuse, and a file
 * that was named has to be there.
 * @param files - Where the command looked
 * @param isUnread - The file that was named with `--env` is missing or can't be read
 */
export function noConnectionStringFoundError(files: string[], isUnread = false): KeepError {
  return {
    success: false,
    error: "no_connection_string_found",
    message: isUnread
      ? `The file ${files.join(", ")} was not found, or it can't be read.`
      : `No connection string of a Prisma Postgres database was found. The command looks for ${CONNECTION_STRING_NAMES.slice(0, -1).join(", ")} and ${CONNECTION_STRING_NAMES.at(-1)} in ${files.join(", ")} and the environment.`,
    retryable: false,
    hint: `Run this in the project's folder, or name the file with --env. Never pass the connection string itself. If you can't, ${CLAIM_LINK}`,
  };
}

/**
 * For `proof_failed` when there were more than {@link MAX_PROOFS}: the right one may be among the rest.
 * @param files - The files that were read
 */
export function rightDatabaseNotFoundError(files: string[]): KeepError {
  return {
    success: false,
    error: "proof_failed",
    message: `The command found the connection strings of more than ${MAX_PROOFS} databases in ${files.join(", ")} and the environment. It tried the first ${MAX_PROOFS}, and none of them belongs to this project.`,
    retryable: false,
    hint: `Check the project ID, and name the file with this database's connection string with --env. If you can't, ${CLAIM_LINK}`,
  };
}

type Call = { projectId: string; proofs: string[] };

/** One call, never repeated: the first one may still be running, and a wrong code uses up a try. */
async function post<Answer>(
  url: string,
  timeoutMs: number,
  call: Call & ({ email: string } | { code: string }),
  answers: z.ZodType<Answer>
): Promise<Answer | KeepError> {
  const agent = agentName();
  let status: number;
  let answer: unknown;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        ...call,
        agent: agent === "none" ? "other" : agent,
        cliVersion: version,
        telemetry: isTelemetryEnabled(),
      }),
      // The address goes to this service and nowhere else.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    answer = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    });
  } catch {
    return keepError("service_unreachable");
  }

  const known = z.union([answers, ErrorAnswer]).safeParse(answer);
  if (known.success) return known.data;
  // An older service doesn't have these calls. A 429 of this kind comes from in front of it.
  return keepError(status >= 500 || status === 429 ? "service_unreachable" : "not_available");
}

/** Has the service email the user a code and a button, and keep the database for longer. */
export function requestCode(workerUrl: string, call: Call & { email: string }) {
  return post<CodeSent>(`${workerUrl}/keep/request`, 20_000, call, CodeSentAnswer);
}

/** Moves the database into the user's account. */
export function confirmCode(workerUrl: string, call: Call & { code: string }) {
  return post<Kept>(`${workerUrl}/keep/confirm`, 40_000, call, KeptAnswer);
}
