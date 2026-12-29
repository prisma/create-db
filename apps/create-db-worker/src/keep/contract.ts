/**
 * What `POST /keep/request` and `POST /keep/confirm` answer, and what the page
 * behind the button in the email gets.
 *
 * An error has the shape of every `create-db --json` error, because the command
 * prints it as it is. The worker does not know the claim link the command
 * printed, so the texts only say "the claim link". Keep this file free of
 * `cloudflare:` imports, so that tests of other packages can load it.
 */

export type CodeSent = {
	success: true;
	state: 'code_sent';
	projectId: string;
	/** When the database is deleted unless the user finishes with the code or the button. */
	deletionDate: string;
	/** When the public claim link stops working: the deletion time from the creation. */
	claimLinkEndsAt?: string;
	codeExpiresAt: string;
};

export type Kept = {
	success: true;
	state: 'kept';
	projectId: string;
	workspaceId: string;
	databaseId: string;
};

type ErrorEntry = {
	status: number;
	/** Whether the same command can work later. */
	retryable: boolean;
	/** `{names}` in the texts are filled in from the details of the error. */
	message: string;
	hint: string;
	/** For an error that always has a waiting time. */
	retryAfterSeconds?: number;
};

/** The way without this command. The claim link ends at the first deletion time, the button in an email does not. */
const CLAIM_LINK = 'give the user the claim link. If it has ended, the button in the newest email from Prisma still works.';

const ERRORS = {
	invalid_request: {
		status: 400,
		retryable: false,
		message: "The service didn't understand this request.",
		hint: `Run the same command again, starting with npx create-db@latest claim. If it fails again, ${CLAIM_LINK}`,
	},
	invalid_email: {
		status: 400,
		retryable: false,
		message: "This email address can't be used.",
		hint: 'Check it with the user, or ask for another one.',
	},
	invalid_code: {
		status: 400,
		retryable: false,
		message: 'A code has six digits.',
		hint: 'Ask the user for the code in the newest email from Prisma.',
	},
	proof_failed: {
		status: 403,
		retryable: false,
		message: "The connection string doesn't belong to this project.",
		hint: `Check the project ID and the env file. If both are right, ${CLAIM_LINK}`,
	},
	not_available: {
		status: 404,
		retryable: false,
		message: "Keeping a database by email isn't available right now.",
		hint: `Instead, ${CLAIM_LINK}`,
	},
	wrong_code: {
		status: 422,
		retryable: false,
		message: "This code isn't right. Tries left: {attemptsLeft}.",
		hint: 'Ask the user to check the newest email from Prisma.',
	},
	code_expired: {
		status: 410,
		retryable: false,
		message: "This code doesn't work any more.",
		hint: 'The user can use the button in the email. Or run claim with --email again to send a new code.',
	},
	database_gone: {
		status: 410,
		retryable: false,
		message: "This database was deleted, or it's already in an account.",
		hint: 'Check with: npx create-db@latest status {projectId} --json',
	},
	account_unavailable: {
		status: 409,
		retryable: false,
		message: "Prisma can't use this email address for an account.",
		hint: 'Ask the user for another address. For questions: support@prisma.io',
	},
	workspace_limit: {
		status: 429,
		retryable: false,
		message: 'You can keep up to 5 databases in 24 hours this way.',
		hint: 'Nothing is lost. The user can press the button in the email again tomorrow.',
	},
	rate_limited: {
		status: 429,
		retryable: true,
		message: 'Too many requests.',
		hint: `Try again in {retryAfterSeconds} seconds. If that's more than a few minutes, don't wait: ${CLAIM_LINK}`,
		retryAfterSeconds: 60,
	},
	service_unreachable: {
		status: 503,
		retryable: true,
		message: "Prisma didn't answer.",
		hint: `Run the same command again in a minute. If it still fails, ${CLAIM_LINK}`,
		retryAfterSeconds: 60,
	},
} satisfies Record<string, ErrorEntry>;

export type KeepErrorCode = keyof typeof ERRORS;

export type KeepError = {
	success: false;
	error: KeepErrorCode;
	message: string;
	retryable: boolean;
	hint: string;
	retryAfterSeconds?: number;
	/** Only with `wrong_code`. */
	attemptsLeft?: number;
};

export type ErrorDetails = { projectId?: string; retryAfterSeconds?: number; attemptsLeft?: number };

export function keepError(error: KeepErrorCode, details: ErrorDetails = {}): KeepError {
	const entry: ErrorEntry = ERRORS[error];
	const { attemptsLeft, retryAfterSeconds = entry.retryAfterSeconds } = details;
	const values: Record<string, unknown> = { ...details, retryAfterSeconds };
	const fillIn = (text: string) => text.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
	return {
		success: false,
		error,
		message: fillIn(entry.message),
		retryable: entry.retryable,
		hint: fillIn(entry.hint),
		...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
		...(attemptsLeft !== undefined && { attemptsLeft }),
	};
}

export function errorStatus({ error }: KeepError): number {
	return ERRORS[error].status;
}

/** The agents an email can name. The platform has the same list. */
const AGENTS = ['codex', 'claude', 'antigravity', 'zed', 't3code', 'opencode', 'cursor', 'gemini', 'windsurf', 'githubcopilot', 'openai'];

export function knownAgent(agent: string): string {
	return AGENTS.includes(agent) ? agent : 'other';
}

/**
 * What the page behind the button shows when there is nothing to keep, or what
 * became of a click. `ended`: the database was deleted or is in an account
 * already, or a newer email has replaced this link. "This wasn't me" works
 * then too.
 */
export type KeepState =
	'kept' | 'declined' | 'ended' | 'link_not_valid' | 'account_unavailable' | 'workspace_limit' | 'try_again' | 'closed';

/** The page before a click. `open` means that the user can still keep the database, or say that it wasn't them. */
export type KeepView =
	| { state: KeepState }
	| {
			state: 'open';
			agent: string;
			/** The address with most of it hidden. */
			emailHint: string;
			databaseCreatedAt: string;
			deletionDate: string;
	  };
