import { DurableObject } from 'cloudflare:workers';

/**
 * How a claim request ended, as the agent that opened it may see it. None of
 * them says whose account a database is in.
 *
 * - `kept`: the person approved, and the database is in the workspace they chose.
 * - `cancelled`: the person said no.
 * - `already_claimed`, `deleted`: the database left create-db another way.
 * - `gone`: one of those two, and there is no record of which.
 * - `uncertain`: the person said no after an attempt whose answer was lost, so
 *   the database may still move.
 */
export const CLAIM_RESULTS = ['kept', 'cancelled', 'already_claimed', 'deleted', 'gone', 'uncertain'] as const;
export type ClaimResult = (typeof CLAIM_RESULTS)[number];

/** `waiting`: no answer yet. `expired`: there was none in time. See `ClaimAttempt` for what that says about the database. */
export type ClaimRequestStatus = ClaimResult | 'waiting' | 'expired';

export type NewClaimRequest = {
	projectID: string;
	/** Shown in the terminal and on the approval page, so the person can compare them. */
	code: string;
	/** SHA-256 of the token that reads the status. The token itself is not stored. */
	pollTokenHash: string;
	/** One of a fixed list of client names, for counting. */
	client: string;
	expiresAt: number;
};

/**
 * Whether an attempt to move the database ended without a clear answer.
 *
 * - `none`: no such attempt.
 * - `open`: there was one, and the database may still move.
 * - `past`: there was one, and it can no longer move the database. A lookup
 *   made now says for certain where the database is.
 */
export type ClaimAttempt = 'none' | 'open' | 'past';

export type ClaimRequestView = Omit<NewClaimRequest, 'pollTokenHash'> & {
	status: ClaimRequestStatus;
	attempt: ClaimAttempt;
	/** The hash of the browser the request belongs to, once one has opened it. */
	browser: string | null;
};

/** `ended`: whether this very call gave the request its result. */
export type FinishedClaimRequest = { status: ClaimRequestStatus; ended: boolean };

/** `settledBefore`: the `settledAt` of the attempts before this one. */
type Lock = { key: string; until: number; settledBefore: number };

/** How long one attempt to move the database holds the request. */
export const LOCK_MS = 60 * 1000;

/**
 * How long after its start an attempt without an answer may still move the
 * database. The Management API gives no limit, so this is a generous guess:
 * far longer than any request to it is kept open.
 */
export const SETTLE_MS = 5 * 60 * 1000;

/** How long the answer can still be read after the request has expired. */
export const RETENTION_MS = 60 * 60 * 1000;

/**
 * One request of an agent to keep a database, named after a random id. A
 * Durable Object handles one call at a time, so of two approvals only one can
 * move the database. It holds no sign-in, no account and no connection string,
 * and removes itself an hour after the request has expired.
 */
export class ClaimRequest extends DurableObject {
	/** False when the id is taken, which leaves the first request as it was. */
	async open(request: NewClaimRequest): Promise<boolean> {
		if (await this.ctx.storage.get('request')) {
			return false;
		}
		await this.ctx.storage.put('request', request);
		await this.ctx.storage.setAlarm(request.expiresAt + RETENTION_MS);
		return true;
	}

	async view(): Promise<ClaimRequestView | null> {
		const request = await this.ctx.storage.get<NewClaimRequest>('request');
		if (!request) {
			return null;
		}
		const { pollTokenHash: _, ...rest } = request;
		return {
			...rest,
			status: await this.status(request),
			attempt: await this.attempt(),
			browser: (await this.ctx.storage.get<string>('browser')) ?? null,
		};
	}

	/** Gives the request to the first browser that opens it. False for any other. */
	async bind(browser: string): Promise<boolean> {
		if (!(await this.ctx.storage.get('request'))) {
			return false;
		}
		const bound = await this.ctx.storage.get<string>('browser');
		if (!bound) {
			await this.ctx.storage.put('browser', browser);
		}
		return !bound || bound === browser;
	}

	/** The status, for the holder of the poll token. Null for any other caller. */
	async poll(pollTokenHash: string): Promise<{ status: ClaimRequestStatus; expiresAt: number } | null> {
		const request = await this.ctx.storage.get<NewClaimRequest>('request');
		if (!request || request.pollTokenHash !== pollTokenHash) {
			return null;
		}
		return { status: await this.status(request), expiresAt: request.expiresAt };
	}

	/**
	 * Takes the request for one attempt to move the database. Answers the key
	 * of the lock, or null when the request has ended or another attempt is
	 * running.
	 */
	async lock(): Promise<string | null> {
		const request = await this.ctx.storage.get<NewClaimRequest>('request');
		if (!request || (await this.currentLock()) || (await this.status(request)) !== 'waiting') {
			return null;
		}
		const now = Date.now();
		const settledBefore = (await this.ctx.storage.get<number>('settledAt')) ?? 0;
		const lock: Lock = { key: crypto.randomUUID(), until: now + LOCK_MS, settledBefore };
		await this.ctx.storage.put({ lock, settledAt: now + SETTLE_MS });
		return lock.key;
	}

	/** Gives the request back after an attempt that surely moved nothing. Only the holder of the lock can. */
	async unlock(key: string): Promise<void> {
		const lock = await this.currentLock();
		if (lock?.key === key) {
			await this.ctx.storage.put('settledAt', lock.settledBefore);
			await this.ctx.storage.delete('lock');
		}
	}

	/**
	 * Ends the request. `kept` is reported only for a database that did move,
	 * so it replaces any other result. Every other result needs a request that
	 * is still waiting and that no other attempt holds. A `cancelled` promises
	 * that nothing moves, so it becomes `uncertain` while something still can.
	 */
	async finish(result: ClaimResult, key?: string): Promise<FinishedClaimRequest | null> {
		const request = await this.ctx.storage.get<NewClaimRequest>('request');
		if (!request) {
			return null;
		}
		const status = await this.status(request);
		const lock = await this.currentLock();
		const allowed = result === 'kept' ? status !== 'kept' : status === 'waiting' && (!lock || lock.key === key);
		if (!CLAIM_RESULTS.includes(result) || !allowed) {
			return { status, ended: false };
		}
		const stored = result === 'cancelled' && (await this.attempt()) === 'open' ? 'uncertain' : result;
		await this.ctx.storage.put('result', stored);
		await this.ctx.storage.delete('lock');
		return { status: stored, ended: true };
	}

	async alarm(): Promise<void> {
		await this.ctx.storage.deleteAll();
	}

	private async currentLock(): Promise<Lock | undefined> {
		const lock = await this.ctx.storage.get<Lock>('lock');
		return lock && lock.until > Date.now() ? lock : undefined;
	}

	private async attempt(): Promise<ClaimAttempt> {
		const settledAt = await this.ctx.storage.get<number>('settledAt');
		if (!settledAt) {
			return 'none';
		}
		return settledAt > Date.now() ? 'open' : 'past';
	}

	private async status(request: NewClaimRequest): Promise<ClaimRequestStatus> {
		const result = await this.ctx.storage.get<ClaimResult>('result');
		if (result) {
			return result;
		}
		// An approval that is being carried out is not cut off by the clock.
		return request.expiresAt > Date.now() || (await this.currentLock()) ? 'waiting' : 'expired';
	}
}

/** 32 lowercase hex characters: a random UUID without its dashes. */
const REQUEST_ID_PATTERN = /^[a-f0-9]{32}$/;

export function isClaimRequestId(value: unknown): value is string {
	return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}
