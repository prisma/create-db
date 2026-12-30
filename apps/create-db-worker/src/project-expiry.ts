import { DurableObject } from 'cloudflare:workers';

/** `2026-10-30T12:48:58Z`: ISO 8601 UTC to the second, the form every surface prints. */
export function toDeletionDate(deleteAt: number): string {
	return new Date(deleteAt).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Adds a member to a project creation response, next to what the Management API
 * returned. A body without a project (an error, or not JSON) is returned
 * unchanged. The member is put into the text as the last one, so every byte the
 * Management API sent stays as it was.
 */
export function withMember(prismaText: string, name: string, value: string): string {
	try {
		const body = JSON.parse(prismaText);
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return prismaText;
		}
		const projectID = body.data ? body.data.id : body.id;
		if (typeof projectID !== 'string' || !projectID) {
			return prismaText;
		}
		// The body is an object with a project in it, so its last brace closes
		// it and a member comes before that brace.
		const end = prismaText.lastIndexOf('}');
		return `${prismaText.slice(0, end)},"${name}":${JSON.stringify(value)}${prismaText.slice(end)}`;
	} catch {
		return prismaText;
	}
}

/** Adds the deletion time to a project creation response. */
export function withDeletionDate(prismaText: string, deleteAt: number): string {
	return withMember(prismaText, 'deletionDate', toDeletionDate(deleteAt));
}

/** How a project left create-db: a user claimed it, or this worker deleted it. */
export type ProjectOutcome = 'claimed' | 'deleted';

/** How long the outcome is kept, for people and agents who come back to an old claim link. */
export const OUTCOME_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** How long a record outlives the deletion time, so that the job that deletes the project still finds it. */
export const RECORD_GRACE_MS = 24 * 60 * 60 * 1000;

/** The connection string from the creation, and one for each repeat of a create that may get a new one. */
const MAX_PROOF_HASHES = 6;

/** How far the clock of a job that deletes may be ahead: a time this close counts as come. */
const DUE_TOLERANCE_MS = 60 * 1000;

/** How long a yes keeps a project. It counts from the first yes, so nobody can renew a project for ever. */
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** Far longer than a request to keep a project waits for the platform's answer. */
export const KEEP_ANSWER_MS = 2 * 60 * 1000;

/** How long a deletion waits for a confirm: enough for its answer, and for a second try when that answer got lost. */
export const CONFIRM_MS = 10 * 60 * 1000;

/** A deletion waits for confirms no longer than this past the deletion time, so wrong codes cannot keep a project. */
export const MAX_CONFIRM_DELAY_MS = 60 * 60 * 1000;

/** How long a deletion counts as running after it started: a workflow step is cut off after 10 minutes. */
export const DELETING_MS = 10 * 60 * 1000;

/** Whether a deletion time is far enough ahead that a job must leave the project alone. */
export const isPostponed = (deleteAt: number | null | undefined) =>
	typeof deleteAt === 'number' && deleteAt > Date.now() + DUE_TOLERANCE_MS;

/** Each request to keep a project, with the time by which the platform has answered it. */
type KeepRequests = Record<string, number>;

/** Without the requests that were answered by `time`. */
const answeredAfter = (time: number, requests: KeepRequests): KeepRequests =>
	Object.fromEntries(Object.entries(requests).filter(([, answeredBy]) => answeredBy > time));

/** What a new request to keep a project gets. `moved` says whether the deletion time was another one before. */
type StartedKeep = { requestId: string; deleteAt: number; moved: boolean; claimLinkEndsAt?: number };

type StoredRecord = {
	deleteAt?: number;
	/** When the public claim link stops working: the deletion time from the creation, also after `deleteAt` has moved. */
	claimLinkEndsAt?: number;
	proofHashes?: string[];
	outcome?: ProjectOutcome;
	/** The deletion time since the first yes. It is set once and stays. */
	keepUntil?: number;
	/** The requests to keep this project. A refused or declined one is taken out. */
	keepRequests?: KeepRequests;
	/** The deletion time without them. It comes back when none is left. */
	deleteAtBefore?: number;
	/** When "This wasn't me" was last pressed. */
	declinedAt?: number;
	/** A deletion waits until then, because a confirm has started. */
	confirmingUntil?: number;
	/** When the last deletion started. */
	deletingAt?: number;
	/** Somebody asked to keep this project with telemetry off, so no event is sent about it. */
	noEvents?: boolean;
};

/** What an outcome replaces. The hashes stay, so someone who comes back later still gets an exact answer. */
const REPLACED_BY_OUTCOME = [
	'deleteAt',
	'claimLinkEndsAt',
	'keepUntil',
	'keepRequests',
	'deleteAtBefore',
	'declinedAt',
	'confirmingUntil',
	'deletingAt',
] satisfies Array<keyof StoredRecord>;

/** Whether a deletion of this project has started and may still go through. */
const isBeingDeleted = ({ deletingAt }: StoredRecord) => deletingAt !== undefined && Date.now() - deletingAt < DELETING_MS;

const ifAhead = (time: number | undefined) => (time !== undefined && time > Date.now() ? time : null);

/**
 * One per project, named after it. It holds the time when the project is
 * deleted, and both jobs that delete projects ask it right before they do. It
 * also holds when the claim link stops working, and hashes that let someone
 * with the connection string prove it (see `keep-proof.ts`).
 *
 * The deletion time moves when somebody asks to keep the project by email. No
 * method waits for anything but this object's own storage, so two calls at the
 * same moment run one after the other.
 *
 * Once the project was claimed or deleted, it holds which of the two, and the
 * hashes. The record removes itself: a day after the deletion time, or 90 days
 * after the outcome.
 */
export class ProjectExpiry extends DurableObject {
	/** Writes the record of a new project. */
	async open({ deleteAt, proofHashes }: { deleteAt: number; proofHashes: string[] }): Promise<void> {
		if (await this.readOutcome()) {
			return;
		}
		await this.ctx.storage.put({ deleteAt, claimLinkEndsAt: deleteAt, proofHashes });
		await this.ctx.storage.setAlarm(deleteAt + RECORD_GRACE_MS);
	}

	/** Adds the proof of a newer connection string. False when the project has no deletion time or enough proofs. */
	async addProofHash(hash: string): Promise<boolean> {
		const stored = await this.ctx.storage.get<number | string[]>(['deleteAt', 'proofHashes']);
		const hashes = (stored.get('proofHashes') as string[] | undefined) ?? [];
		if (!stored.has('deleteAt') || hashes.length >= MAX_PROOF_HASHES) {
			return false;
		}
		await this.ctx.storage.put('proofHashes', [...hashes, hash]);
		return true;
	}

	/**
	 * Whether one of these hashes belongs to a connection string of this project.
	 * `failed` also stands for a project without a record or without hashes, so
	 * the answer does not tell which projects exist. Only a right proof learns
	 * that the project was claimed, or is `gone`: deleted, or being deleted.
	 */
	async checkProof(hashes: string[]): Promise<'ok' | 'claimed' | 'gone' | 'failed'> {
		const record = await this.#load();
		if (!hashes.some((hash) => record.proofHashes?.includes(hash))) {
			return 'failed';
		}
		if (record.outcome === 'claimed') {
			return 'claimed';
		}
		return record.deleteAt === undefined || isBeingDeleted(record) ? 'gone' : 'ok';
	}

	/** When the project is deleted. Null without a record, after a claim or a deletion, and once the time has come. */
	async read(): Promise<number | null> {
		return ifAhead(await this.ctx.storage.get<number>('deleteAt'));
	}

	/**
	 * The deletion time as `read` gives it, the end of the claim link, whether the
	 * project is kept for a request, and whether events are off.
	 */
	async readDates(): Promise<{ deleteAt: number | null; claimLinkEndsAt: number | null; hasOpenRequest: boolean; noEvents: boolean }> {
		const { deleteAt, claimLinkEndsAt, keepRequests = {}, noEvents } = await this.#load();
		return {
			deleteAt: ifAhead(deleteAt),
			claimLinkEndsAt: claimLinkEndsAt ?? null,
			hasOpenRequest: Object.keys(keepRequests).length > 0,
			noEvents: noEvents === true,
		};
	}

	/**
	 * When the claim link of a project stops working before the project is
	 * deleted, because the deletion time has moved. Else null. It stays after the
	 * deletion time has come: the link must not work again until the project is gone.
	 */
	async readClaimLinkEnd(): Promise<number | null> {
		const { deleteAt, claimLinkEndsAt } = await this.#load();
		return deleteAt !== undefined && claimLinkEndsAt !== undefined && deleteAt > claimLinkEndsAt ? claimLinkEndsAt : null;
	}

	/**
	 * Moves the deletion time to 30 days after the first yes. Call it before the
	 * platform sends the email, so the date in the email is true, and tell
	 * `settleKeep` what the platform answered. Null when there is nothing to keep:
	 * no record, claimed, deleted, being deleted, or the 30 days are over.
	 */
	async keep({ noEvents }: { noEvents: boolean }): Promise<StartedKeep | null> {
		const record = await this.#load();
		const { deleteAt, claimLinkEndsAt, keepRequests = {}, keepUntil = Math.ceil((Date.now() + KEEP_MS) / 1000) * 1000 } = record;
		if (deleteAt === undefined || record.outcome || isBeingDeleted(record) || !ifAhead(keepUntil)) {
			return null;
		}
		const requestId = crypto.randomUUID();
		await this.#moveTo(keepUntil, {
			keepUntil,
			keepRequests: { ...keepRequests, [requestId]: Date.now() + KEEP_ANSWER_MS },
			...(Object.keys(keepRequests).length === 0 && { deleteAtBefore: deleteAt }),
			...(noEvents && { noEvents }),
		});
		return { requestId, deleteAt: keepUntil, moved: keepUntil !== deleteAt, claimLinkEndsAt };
	}

	/**
	 * What the platform answered to a request, and when. A refused one is taken
	 * out, and so is one that `decline` has ended since. After the last one the
	 * project has its earlier deletion time again. Without a clear answer the
	 * platform may have sent the email, so such a request is not refused. A repeat
	 * with the same time changes nothing. Returns the deletion time from now on,
	 * or null without one.
	 */
	async settleKeep(requestId: string, { answeredAt, refused }: { answeredAt: number; refused: boolean }): Promise<number | null> {
		const { deleteAt, deleteAtBefore, declinedAt = 0, keepRequests = {} } = await this.#load();
		if (deleteAt === undefined || deleteAtBefore === undefined || !(requestId in keepRequests)) {
			return deleteAt ?? null;
		}
		const { [requestId]: _, ...others } = keepRequests;
		const hasEnded = refused || answeredAt <= declinedAt;
		// The platform has one request per project, so this one takes the place of those from before.
		const left = hasEnded ? others : { ...answeredAfter(answeredAt, others), [requestId]: answeredAt };
		return this.#keepFor(left, deleteAt, { deleteAtBefore });
	}

	/**
	 * Lets a deletion wait while a confirm runs. The deletion time stays, so wrong
	 * codes do not keep a project. False when the project is deleted or being
	 * deleted. True for a claimed one: an earlier try of this confirm may have
	 * claimed it.
	 */
	async startConfirm(): Promise<boolean> {
		const record = await this.#load();
		if (record.outcome === 'deleted' || isBeingDeleted(record)) {
			return false;
		}
		if (record.deleteAt !== undefined && !record.outcome) {
			await this.ctx.storage.put('confirmingUntil', Date.now() + CONFIRM_MS);
		}
		return true;
	}

	/**
	 * "This wasn't me", pressed at this time. It ends the requests that the
	 * platform had answered by then. One that came later goes on, because its email
	 * names the later time. One whose answer is not here yet waits for it, unless no
	 * other came before: then the button can only be from its email. Without any,
	 * the deletion time moves to `latest`, unless it is earlier already.
	 * Returns the deletion time from now on, or null without one.
	 */
	async decline({ pressedAt, latest }: { pressedAt: number; latest: number }): Promise<number | null> {
		const { deleteAt, declinedAt, keepRequests = {} } = await this.#load();
		if (deleteAt === undefined) {
			return null;
		}
		const [first = 0, ...others] = Object.values(keepRequests);
		// A request from before would still be here, or have been declined.
		const isFirst = first > Date.now() && others.length === 0 && declinedAt === undefined;
		return this.#keepFor(isFirst ? {} : answeredAfter(pressedAt, keepRequests), deleteAt, {
			deleteAtBefore: Math.min(deleteAt, latest),
			declinedAt: Math.max(declinedAt ?? 0, pressedAt),
		});
	}

	/**
	 * Asked right before each deletion. `postponed` means that the project has a
	 * later deletion time than the job that asks, or that a confirm is running.
	 * Without a record, the project is due.
	 */
	async startDeletion(): Promise<'delete' | 'claimed' | 'postponed'> {
		const { outcome, deleteAt, confirmingUntil = 0 } = await this.#load();
		if (outcome === 'claimed') {
			return 'claimed';
		}
		if (deleteAt === undefined) {
			return 'delete';
		}
		const now = Date.now();
		if (isPostponed(deleteAt) || (now < confirmingUntil && now < deleteAt + MAX_CONFIRM_DELAY_MS)) {
			return 'postponed';
		}
		await this.ctx.storage.put('deletingAt', now);
		return 'delete';
	}

	/** Stores the outcome instead of the times, which no longer apply. False when this outcome was stored before. */
	async storeOutcome(outcome: ProjectOutcome): Promise<boolean> {
		if ((await this.readOutcome()) === outcome) {
			return false;
		}
		await Promise.all([
			this.ctx.storage.delete(REPLACED_BY_OUTCOME),
			this.ctx.storage.put('outcome', outcome),
			this.ctx.storage.setAlarm(Date.now() + OUTCOME_RETENTION_MS),
		]);
		return true;
	}

	async readOutcome(): Promise<ProjectOutcome | null> {
		return (await this.ctx.storage.get<ProjectOutcome>('outcome')) ?? null;
	}

	async alarm(): Promise<void> {
		// Records from before the grace period have their alarm at the deletion time itself.
		const deleteAt = await this.ctx.storage.get<number>('deleteAt');
		if (deleteAt !== undefined && deleteAt + RECORD_GRACE_MS > Date.now()) {
			await this.ctx.storage.setAlarm(deleteAt + RECORD_GRACE_MS);
			return;
		}
		await this.ctx.storage.deleteAll();
	}

	async #load(): Promise<StoredRecord> {
		return Object.fromEntries(await this.ctx.storage.list());
	}

	/** Leaves the deletion time as it is for these requests. Without any, it becomes `deleteAtBefore`. Returns the one it is then. */
	async #keepFor(keepRequests: KeepRequests, deleteAt: number, changes: StoredRecord & { deleteAtBefore: number }): Promise<number> {
		const next = Object.keys(keepRequests).length > 0 ? deleteAt : changes.deleteAtBefore;
		await this.#moveTo(next, { ...changes, keepRequests });
		return next;
	}

	/** Changes the deletion time, and the alarm with it. Writes that start together are stored together. */
	async #moveTo(deleteAt: number, changes: StoredRecord = {}): Promise<void> {
		await Promise.all([this.ctx.storage.put({ ...changes, deleteAt }), this.ctx.storage.setAlarm(deleteAt + RECORD_GRACE_MS)]);
	}
}

/**
 * The record of a project. The Management API and the claim link also take an id
 * without its `proj_`, and both forms must lead to the same record.
 */
export function projectRecord(expiry: DurableObjectNamespace<ProjectExpiry>, projectID: string): DurableObjectStub<ProjectExpiry> {
	return expiry.get(expiry.idFromName(projectID.startsWith('proj_') ? projectID : `proj_${projectID}`));
}

/**
 * Records that this worker deleted a project. Call it only after the
 * Management API confirmed the deletion. Never throws: a failure costs the
 * claim page the exact answer and nothing else.
 */
export async function recordDeletion(expiry: DurableObjectNamespace<ProjectExpiry>, projectID: string): Promise<void> {
	try {
		await projectRecord(expiry, projectID).storeOutcome('deleted');
	} catch {
		console.error('Error recording a deletion');
	}
}
