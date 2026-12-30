import { randomUUID } from "crypto";

import { version } from "../../../package.json";
import { getCommandName } from "../../core/database.js";
import {
  confirmCode,
  findProofs,
  keepError,
  MAX_PROOFS,
  noConnectionStringFoundError,
  requestCode,
  rightDatabaseNotFoundError,
  type CodeSent,
  type KeepError,
  type Kept,
} from "../../core/keep.js";
import {
  flushAnalytics,
  getClaimWorkerUrl,
  getCreateWorkerUrl,
  sendAnalyticsEvent,
} from "../../core/services.js";
import { claimLinkProblem, projectClaimUrl } from "../../core/status.js";
import { agentName, isPlainOutput } from "../../utils/agent-env.js";
import { agentQuestionVariant } from "../../utils/agent-question-variant.js";
import { formatDateInWords } from "../../utils/deletion-time.js";
import { DEFAULT_ENV_FILES, ENV_IS_A_FILE, envFlag, isUrl } from "../../utils/env-utils.js";
import { CliError, HINTS } from "../errors.js";
import { exitWhenFlushed, printError, printJson } from "../output.js";
import type { ClaimFlagsInput } from "./claim.js";
import { failLookup } from "./status.js";

/** What the command prints: `lines` for a person, and the two messages for an agent. */
type Texts = {
  readFirst?: string;
  userMessage: string;
  nextStep: string;
  lines: string[];
};

const claimCommand = (projectId: string) => `npx create-db@latest claim ${projectId}`;

function codeSentTexts(answer: CodeSent, email: string, claimUrl: string, envFile?: string): Texts {
  const { projectId, claimLinkEndsAt } = answer;
  const stays = `The database now stays until ${formatDateInWords(answer.deletionDate)}.`;
  const linkWorks = claimLinkEndsAt !== undefined && Date.parse(claimLinkEndsAt) > Date.now();
  const finish = `${claimCommand(projectId)} --code <code>${envFlag(envFile)}`;
  const status = `npx create-db@latest status ${projectId} --json`;
  return {
    readFirst:
      "Nothing here is secret. To finish, you need the 6-digit code from Prisma's email. Only the user can give it to you. Ask for it in your final answer, because the user can't see this output.",
    userMessage: `${stays} Prisma sent an email to ${email}. Is this address right? Whoever gets the email can take the database. Paste the 6-digit code from it here, and I'll finish your account. The code works for 15 minutes, and nobody can sign in with it. If you're later than that, press the button in the same email, and then "Keep it" on the page.${linkWorks ? ` If no email comes, you can sign up yourself until ${formatDateInWords(claimLinkEndsAt)}: ${claimUrl}` : ""}`,
    nextStep: `When the user gives you the code, run: ${finish} --json. Write the code without the space. Don't look for the code yourself, for example in the user's inbox. If the address was wrong, run your command with --email again, with the right address. If no email came after a minute, check the spam folder with the user, then run that command once more. If the user pressed the button instead, check with: ${status}. "state": "unclaimed" means they still have to press "Keep it" on the page. "outcome": "claimed" means it's done. If it says so but the user didn't use the code, the button or the claim link, someone else has the database: tell the user to write to support@prisma.io.`,
    lines: [
      `Prisma sent an email to ${email}. ${stays}`,
      `Finish with the 6-digit code from the email, without the space: ${finish}`,
      'Or press the button in the email, and then "Keep it" on the page.',
    ],
  };
}

function keptTexts({ workspaceId, projectId, databaseId }: Kept): Texts {
  const consoleUrl =
    workspaceId && databaseId
      ? `https://console.prisma.io/${[workspaceId, projectId, databaseId].map((id) => id.replace(/^(wksp|proj|db)_/, "")).join("/")}`
      : "https://console.prisma.io/";
  return {
    userMessage: `The database is in your Prisma account now, and it no longer has a deletion date. Open it here: ${consoleUrl} . Sign in with the same email address. If you use GitHub, it must be your main address there. No password yet? Choose "Forgot password".`,
    nextStep: "Show the user the message with the link. The connection string stays the same.",
    lines: [
      `The database is in your Prisma account now: ${consoleUrl}`,
      'Sign in with the same email address. No password yet? Choose "Forgot password".',
    ],
  };
}

function checkFlags({ email, code, env, open }: ClaimFlagsInput) {
  let problem: string | undefined;
  let hint: string = HINTS.invalid_claim_flag;
  if (email !== undefined && code !== undefined) {
    problem = "Use --email first, and then --code with the code from the email, not both at once.";
  } else if (email === undefined && code === undefined) {
    problem = "--env only works with --email or --code.";
    hint = "To get the claim link, leave out --env.";
  } else if (open) {
    problem = "--open does not work with --email or --code.";
  } else if (env && isUrl(env)) {
    problem = ENV_IS_A_FILE;
  }
  if (problem) throw new CliError("invalid_flag", problem, { hint });
}

/**
 * Blank, the placeholder of the command that an agent was given, an address it
 * made up, or a connection string, which has an @ too and must not be sent.
 */
const isNoAddress = (email: string) => /^$|[<>:]|@example\.(com|org|net)$/i.test(email);

/**
 * `create-db claim <projectId>` with `--email` or `--code`, for a user who said
 * yes: keeps the database and has Prisma email them a code, then moves it into
 * their account with that code. The env file isn't changed.
 */
export async function handleKeep(
  input: ClaimFlagsInput & { projectId: string }
): Promise<void> {
  checkFlags(input);
  const projectId = input.projectId.trim();
  const claimWorkerUrl = getClaimWorkerUrl();
  const problem = claimLinkProblem(claimWorkerUrl, projectId);
  if (problem) return failLookup(problem, input.json);

  const email = input.email?.trim();
  const code = input.code?.replace(/[\s-]/g, "") ?? "";
  const files = input.env ? [input.env] : DEFAULT_ENV_FILES;

  const run = async (): Promise<CodeSent | Kept | KeepError> => {
    if (email !== undefined && isNoAddress(email)) return keepError("invalid_email");
    if (email === undefined && !/^\d{6}$/.test(code)) return keepError("invalid_code");
    const { proofs, unread } = findProofs(projectId, files);
    // .env and .env.local may be missing, but not a file that was named.
    if (input.env && unread.length > 0) return noConnectionStringFoundError(files, true);
    if (proofs.length === 0) return noConnectionStringFoundError(files);
    const call = { projectId, proofs: proofs.slice(0, MAX_PROOFS) };
    const answer = await (email === undefined
      ? confirmCode(getCreateWorkerUrl(), { ...call, code })
      : requestCode(getCreateWorkerUrl(), { ...call, email }));
    return !answer.success && answer.error === "proof_failed" && proofs.length > MAX_PROOFS
      ? rightDatabaseNotFoundError(files)
      : answer;
  };
  const answer = await run();

  // `project-id` matches the create and claim events. Never add the address,
  // the code or a proof here.
  void sendAnalyticsEvent(
    "create_db:claim_command_ran",
    {
      command: getCommandName(),
      "project-id": projectId,
      "agent-question-variant": agentQuestionVariant(projectId),
      agent: agentName(),
      "claim-state": "unknown",
      "has-open-flag": false,
      opened: false,
      "has-json-flag": input.json,
      "has-email-flag": email !== undefined,
      "has-code-flag": email === undefined,
      result: answer.success ? answer.state : answer.error,
      "cli-version": version,
      platform: process.platform,
    },
    randomUUID()
  );

  const claimUrl = projectClaimUrl(claimWorkerUrl, projectId);
  if (!answer.success) {
    // The service doesn't know the claim link that its hint names.
    const error = answer.hint?.includes("claim link") ? { ...answer, claimUrl } : answer;
    if (input.json) printJson(error);
    printError(
      [error.message, error.hint, error.claimUrl && `Claim URL: ${error.claimUrl}`]
        .filter(Boolean)
        .join("\n")
    );
    await flushAnalytics();
    return exitWhenFlushed(1);
  }

  const { lines, ...texts } =
    answer.state === "kept"
      ? keptTexts(answer)
      : codeSentTexts(answer, email ?? "", claimUrl, input.env);
  if (input.json) {
    printJson({ ...answer, ...texts });
  } else if (isPlainOutput()) {
    console.log(`${texts.userMessage}\n\n${texts.nextStep}`);
  } else {
    console.log(lines.join("\n"));
  }
  await flushAnalytics();
  return exitWhenFlushed(0);
}
