import { confirm, log } from "@clack/prompts";

import { openUrlInBrowser } from "./output.js";

/**
 * Environment variables that CI services set. `CI` covers most of them;
 * the rest catch services that don't set it, or jobs that unset it.
 */
const CI_ENV_VARS = [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "BUILD_NUMBER",
  "RUN_ID",
  "CI_NAME",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "CIRCLECI",
  "TRAVIS",
  "BUILDKITE",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "TF_BUILD",
  "CODEBUILD_BUILD_ID",
  "BITBUCKET_BUILD_NUMBER",
  "APPVEYOR",
  "DRONE",
  "SEMAPHORE",
  "NETLIFY",
  "VERCEL",
  "CF_PAGES",
] as const;

/**
 * Whether the CLI runs in CI. A variable counts when it is set to anything
 * other than an empty string, `false` or `0`.
 * @param env - The environment to check
 */
export function isCI(env: NodeJS.ProcessEnv = process.env): boolean {
  return CI_ENV_VARS.some((name) => {
    const value = env[name]?.trim().toLowerCase();
    return (
      value !== undefined && value !== "" && value !== "false" && value !== "0"
    );
  });
}

type TerminalStreams = {
  stdin: { isTTY?: boolean };
  stdout: { isTTY?: boolean };
};

/**
 * Whether to ask, after the database is created, if the claim page should
 * open in the browser. Only a person at a terminal is asked: never in CI,
 * with `--json`, or when stdin or stdout isn't a terminal (an agent, a pipe,
 * a script). `--quiet` asks for the connection string only, and `--open`
 * already opens the page, so neither is asked either.
 * @param input - The parsed `create` flags
 * @param env - The environment, for CI detection
 * @param streams - The streams to check for a terminal
 */
export function shouldOfferToOpenClaimUrl(
  input: { json: boolean; quiet: boolean; open: boolean },
  env: NodeJS.ProcessEnv = process.env,
  streams: TerminalStreams = { stdin: process.stdin, stdout: process.stdout }
): boolean {
  if (input.json || input.quiet || input.open) return false;
  if (streams.stdin.isTTY !== true || streams.stdout.isTTY !== true)
    return false;
  return !isCI(env);
}

export const OPEN_CLAIM_URL_PROMPT =
  "Open the claim page in your browser? (Y/n)";

type OfferDeps = {
  confirm: (options: {
    message: string;
    initialValue: boolean;
  }) => Promise<boolean | symbol>;
  open: typeof openUrlInBrowser;
  warn: (message: string) => void;
};

const defaultDeps: OfferDeps = {
  confirm,
  open: openUrlInBrowser,
  warn: (message) => log.warn(message),
};

/**
 * Ask whether to open the claim page, and open it on yes. Y and Enter answer
 * yes. A browser that fails to open is a warning, not a failure: the
 * database exists and the claim URL is already printed.
 * @param claimUrl - The claim URL to open
 * @param deps - The prompt, opener and warning output, replaceable in tests
 * @returns What happened: `opened`, `declined` or `failed`
 */
export async function offerToOpenClaimUrl(
  claimUrl: string,
  deps: OfferDeps = defaultDeps
): Promise<"opened" | "declined" | "failed"> {
  const answer = await deps.confirm({
    message: OPEN_CLAIM_URL_PROMPT,
    initialValue: true,
  });

  // No, or Ctrl+C (a cancel symbol).
  if (answer !== true) {
    return "declined";
  }

  const opened = deps.open(claimUrl);
  if (!opened.success) {
    deps.warn(
      `Couldn't open your browser (${opened.error}). Open the claim URL above to keep your database.`
    );
    return "failed";
  }

  return "opened";
}
