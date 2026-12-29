import * as z from 'zod';
import { toDeletionDate } from '../project-expiry';
import { knownAgent, type KeepErrorCode, type KeepState } from './contract';

/**
 * The four calls to the Prisma platform, which sends the email, checks the code
 * or the link in it, makes the account and moves the database. No call throws.
 * Nothing the platform writes for people gets into a result or a log line: its
 * texts could quote the address or the code.
 */

export type PlatformEnv = {
	INTEGRATION_TOKEN: string;
	/** Another address for these calls only, to test against. Default: `https://api.prisma.io`. */
	PLATFORM_API_URL?: string;
};

const DEFAULT_API_URL = 'https://api.prisma.io';

const REQUEST_TIMEOUT_MS = 15_000;
/** Longer, because the platform makes an account and moves the database. */
const CONFIRM_TIMEOUT_MS = 30_000;
const LINK_TIMEOUT_MS = 10_000;

export type Failure = {
	ok: false;
	/** For the command. `link_not_valid` only comes for the token of a link. */
	error: KeepErrorCode | 'link_not_valid';
	/** For the page. */
	state: KeepState;
	/** The platform refused the request itself, so the deletion time that moved for it goes back. */
	refused?: true;
	retryAfterSeconds?: number;
	attemptsLeft?: number;
};

/**
 * The platform may have done what it was asked, or not. So a deletion time that
 * has moved stays, and the same call can be made again.
 */
export const NO_CLEAR_ANSWER: Failure = { ok: false, error: 'service_unreachable', state: 'try_again' };

export const DATABASE_GONE: Failure = { ok: false, error: 'database_gone', state: 'ended' };

const FAILURES = new Map<string, Failure>([
	['invalid-email', { ok: false, error: 'invalid_email', state: 'try_again', refused: true }],
	['rate-limit-exceeded', { ok: false, error: 'rate_limited', state: 'try_again', refused: true }],
	['accounts-closed', { ok: false, error: 'not_available', state: 'closed', refused: true }],
	// The platform does not have this route yet, or does not take this worker's token.
	['resource-not-found', { ok: false, error: 'not_available', state: 'closed', refused: true }],
	['project-not-available', DATABASE_GONE],
	['wrong-code', { ok: false, error: 'wrong_code', state: 'try_again' }],
	['code-expired', { ok: false, error: 'code_expired', state: 'try_again' }],
	['account-unavailable', { ok: false, error: 'account_unavailable', state: 'account_unavailable' }],
	['workspace-limit', { ok: false, error: 'workspace_limit', state: 'workspace_limit' }],
	['link-not-valid', { ok: false, error: 'link_not_valid', state: 'link_not_valid' }],
	// Only for "This wasn't me": the user has kept the database in the meantime.
	['already-confirmed', { ok: false, error: 'service_unreachable', state: 'kept' }],
	['email-not-sent', NO_CLEAR_ANSWER],
	['try-again', NO_CLEAR_ANSWER],
]);

const errorAnswer = z.object({
	error: z.object({ code: z.string(), attemptsLeft: z.int().nonnegative().optional().catch(undefined) }),
});

/** Whole seconds, or undefined when the header is missing or says something else. */
function waitingTime(headers: Headers): number | undefined {
	const seconds = headers.get('Retry-After') ?? '';
	return /^[1-9]\d{0,8}$/.test(seconds) ? Number(seconds) : undefined;
}

function readFailure({ status, headers }: Response, answer: unknown): Failure {
	const parsed = errorAnswer.safeParse(answer);
	if (status >= 500 || !parsed.success) {
		console.error(`[keep] no clear answer from the platform, status ${status}`);
		return NO_CLEAR_ANSWER;
	}
	const { code, attemptsLeft } = parsed.data.error;
	const failure = FAILURES.get(code);
	if (!failure) {
		console.error(`[keep] unknown error from the platform${/^[a-z-]{1,40}$/.test(code) ? `: ${code}` : ''}`);
		return NO_CLEAR_ANSWER;
	}
	switch (failure.error) {
		case 'wrong_code':
			return attemptsLeft === undefined ? NO_CLEAR_ANSWER : { ...failure, attemptsLeft };
		case 'rate_limited':
		case 'workspace_limit':
			return { ...failure, retryAfterSeconds: waitingTime(headers) };
		default:
			return failure;
	}
}

/** Sends one call. An answer without the promised fields is no clear answer. */
async function call<T extends object>(
	env: PlatformEnv,
	path: '' | '/confirm' | '/read' | '/decline',
	body: Record<string, string>,
	timeoutMs: number,
	promised: z.ZodType<T>,
): Promise<({ ok: true } & T) | Failure> {
	try {
		const baseUrl = (env.PLATFORM_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
		const response = await fetch(`${baseUrl}/__create-db/account-requests${path}`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${env.INTEGRATION_TOKEN}`,
			},
			body: JSON.stringify(body),
			// The body and the token are for this address only.
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs),
		});
		const answer: unknown = await response.json();
		return response.ok ? { ok: true, ...promised.parse(answer) } : readFailure(response, answer);
	} catch (error) {
		// Only the kind of error: its message can quote the answer.
		console.error(`[keep] no clear answer from the platform: ${error instanceof Error ? error.name : 'unknown error'}`);
		return NO_CLEAR_ANSWER;
	}
}

const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,100}$`));
const date = z.iso.datetime().transform((value) => toDeletionDate(Date.parse(value)));

const accepted = z.object({ codeExpiresAt: date });
const confirmed = z.object({
	projectId: id('proj'),
	workspaceId: id('wksp'),
	databaseId: id('db'),
	createdUser: z.boolean(),
	confirmedVia: z.enum(['code', 'button']),
});
const link = z.discriminatedUnion('state', [
	z.object({
		projectId: id('proj'),
		state: z.literal('open'),
		agent: z.string().transform(knownAgent),
		emailHint: z.string().min(1),
		databaseCreatedAt: date,
		keepUntil: date,
	}),
	z.object({ projectId: id('proj'), state: z.enum(['kept', 'declined', 'ended']) }),
]);
/** `requestEnded` is false when the request has another address by now. */
const declined = z.object({ projectId: id('proj'), requestEnded: z.boolean() });

/** Has the platform email a code and a button to this address. */
export function requestAccount(
	env: PlatformEnv,
	request: { projectId: string; email: string; agent: string; keepUntil: string; caller: string },
) {
	return call(env, '', request, REQUEST_TIMEOUT_MS, accepted);
}

/** Makes the account, or finds it, and moves the database there. The same call again gives the same answer. */
export function confirmAccount(env: PlatformEnv, secret: { projectId: string; code: string } | { token: string }) {
	return call(env, '/confirm', secret, CONFIRM_TIMEOUT_MS, confirmed);
}

/** The project of a link and whether it is still open. Changes nothing. */
export function readLink(env: PlatformEnv, token: string) {
	return call(env, '/read', { token }, LINK_TIMEOUT_MS, link);
}

/** The owner of the address says that they asked for nothing. */
export function declineLink(env: PlatformEnv, token: string) {
	return call(env, '/decline', { token }, LINK_TIMEOUT_MS, declined);
}
