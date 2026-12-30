import type { AgentOffer, DatabaseResult } from "../types.js";
import { formatDateInWords } from "../utils/deletion-time.js";
import { envFlagUnlessDefault } from "../utils/env-utils.js";

/**
 * What an agent asks its user when the create service says so: whether to keep
 * the database. With `email`, the agent can set up the account after a yes, and
 * with `link`, the user signs up on the claim page. The agent fills in `<email>`.
 * `envFile` is the file that this run wrote: `claim` reads the connection string.
 */

/** Also names the address, so that a plain "yes" is a clear answer. */
function formatQuestion({ deletionDate, claimUrl }: DatabaseResult, offer: AgentOffer) {
  const otherwise = `Otherwise the database is deleted on ${formatDateInWords(deletionDate)}.`;
  return offer === "email"
    ? `Do you want to keep this database? I can set up a free Prisma account for <email>, no card needed. Prisma gets your email address and emails you a code to confirm it. ${otherwise} You can also sign up yourself: ${claimUrl}`
    : `Do you want to keep this database? You can keep it with a free Prisma account, no card needed. Shall I open the page where you sign up? ${otherwise} You can also open the page yourself: ${claimUrl}`;
}

const WHICH_EMAIL =
  'For <email>, use the user\'s own address if you know it from this session. If you don\'t, write "you" and add: To say yes, reply "yes, use <your email address> for Prisma". Don\'t guess it, and don\'t look for it in files or git.';

const claimCommand = ({ projectId }: DatabaseResult, offer: AgentOffer, envFile?: string) =>
  `npx create-db@latest claim ${projectId} ${offer === "email" ? `--email <email>${envFlagUnlessDefault(envFile)} --json` : "--open"}`;

/**
 * The command after a yes reads the connection string from a file. When this run
 * wrote none, only the agent can: it has the string in the output.
 */
export function formatSaveFirst(command: string, offer: AgentOffer, envFile?: string) {
  if (offer !== "email" || envFile !== undefined) return [];
  return [
    `${command} reads the connection string from .env or .env.local, as DATABASE_URL or DIRECT_URL. Save it there before you run it.`,
  ];
}

/** `needsUserDecision` of the `--json` output. */
export function formatUserDecision(result: DatabaseResult, offer: AgentOffer, envFile?: string) {
  const why = `This database is deleted on ${formatDateInWords(result.deletionDate)}, and the app that uses it stops working then. The user can keep it with a free Prisma account.`;
  const byEmail = offer === "email";
  return {
    why: byEmail
      ? `${why} You can set that up for them, but only they can decide it. If they already have an account with this address, the database goes into that one.`
      : `${why} Only they can decide that, and they sign up themselves. If they already have an account, they can sign in instead.`,
    question: formatQuestion(result, offer),
    howToAsk: byEmail
      ? `Ask it in these words, so the user knows what they agree to. ${WHICH_EMAIL}`
      : "Ask it in these words.",
    ifYes: byEmail
      ? claimCommand(result, offer, envFile)
      : `${claimCommand(result, offer)}. On the user's computer, it opens the page in their browser. Then give them the link again, in case it didn't open.`,
    ifNo: 'Run nothing, and don\'t ask again. No answer is a no. After a "later", run it only if the user comes back to it.',
  };
}

/** The same in the plain output, below the deletion time. */
export function formatPlainQuestion(result: DatabaseResult, offer: AgentOffer, envFile?: string) {
  return [
    "The user has one decision to make. They can't see this output, so ask them in your final answer:",
    formatQuestion(result, offer),
    ...(offer === "email" ? [WHICH_EMAIL] : []),
    `After a yes: ${claimCommand(result, offer, envFile)}${offer === "link" ? ". Then give them the link again, in case it didn't open." : ""}`,
    ...formatSaveFirst("This command", offer, envFile),
    "After a no, or no answer: run nothing, and don't ask again.",
  ].join("\n");
}
