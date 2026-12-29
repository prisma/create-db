import { DurableObject } from 'cloudflare:workers';

/**
 * How a claim request ended, as the agent that opened it may see it. None of
 * them says whose account a database is in.
 *
 * - `kept`: the person approved, and the database is in the workspace they chose.
 * - `cancelled`: the person said no.
 * - `already_claimed`, `deleted`: the database left create-db another way.
 * - `gone`: one of those two, and there is no record of which.
 */
export const CLAIM_RESULTS = ['kept', 'cancelled', 'already_claimed', 'deleted', 'gone'] as const;
export type ClaimResult = (typeof CLAIM_RESULTS)[number];

/** `waiting`: no answer yet. `expired`: there was none in time, and nothing changed. */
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

export type ClaimRequestView = Omit<NewClaimRequest, 'pollTokenHash'> & {
	status: ClaimRequestStatus;
	/** Someone approved, whether or not the move worked. */
	attempted: boolean;
};

/** `ended`: whether this very call gave the request its result. */
export type FinishedClaimRequest = { status: ClaimRequestStatus; ended: boolean };

type Lock = { key: string; until: number };

/** How long one attempt to move the database holds the request. */
export const LOCK_MS = 60 * 1000;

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
			attempted: (await this.ctx.storage.get<boolean>('attempted')) ?? false,
		};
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
		const lock: Lock = { key: crypto.randomUUID(), until: Date.now() + LOCK_MS };
		await this.ctx.storage.put({ lock, attempted: true });
		return lock.key;
	}

	/** Gives the request back after an attempt that moved nothing. Only the holder of the lock can. */
	async unlock(key: string): Promise<void> {
		if ((await this.currentLock())?.key === key) {
			await this.ctx.storage.delete('lock');
		}
	}

	/**
	 * Ends the request. `kept` is reported only for a database that did move,
	 * so it replaces any other result. Every other result needs a request that
	 * is still waiting and that no other attempt holds.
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
		await this.ctx.storage.put('result', result);
		await this.ctx.storage.delete('lock');
		return { status: result, ended: true };
	}

	async alarm(): Promise<void> {
		await this.ctx.storage.deleteAll();
	}

	private async currentLock(): Promise<Lock | undefined> {
		const lock = await this.ctx.storage.get<Lock>('lock');
		return lock && lock.until > Date.now() ? lock : undefined;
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
