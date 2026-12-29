import { DurableObject } from 'cloudflare:workers';

/** `2026-10-30T12:48:58Z`: ISO 8601 UTC to the second, the form every surface prints. */
export function toDeletionDate(deleteAt: number): string {
	return new Date(deleteAt).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Adds the deletion time to a project creation response, next to what the
 * Management API returned. A body without a project (an error, or not JSON) is
 * returned unchanged. The time is put into the text as the last member, so
 * every byte the Management API sent stays as it was.
 */
export function withDeletionDate(prismaText: string, deleteAt: number): string {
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
		return `${prismaText.slice(0, end)},"deletionDate":${JSON.stringify(toDeletionDate(deleteAt))}${prismaText.slice(end)}`;
	} catch {
		return prismaText;
	}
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

/** Whether a deletion time is far enough ahead that a job must leave the project alone. */
export const isPostponed = (deleteAt: number | null | undefined) =>
	typeof deleteAt === 'number' && deleteAt > Date.now() + DUE_TOLERANCE_MS;

/**
 * One per project, named after it. It holds the time when the project is
 * deleted, and both jobs that delete projects ask it right before they do. It
 * also holds when the claim link stops working, and hashes that let someone
 * with the connection string prove it (see `keep-proof.ts`).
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

	/** When the project is deleted. Null without a record, after a claim or a deletion, and once the time has come. */
	async read(): Promise<number | null> {
		const deleteAt = await this.ctx.storage.get<number>('deleteAt');
		return deleteAt !== undefined && deleteAt > Date.now() ? deleteAt : null;
	}

	/**
	 * Asked right before each deletion. `postponed` means that the project has a
	 * later deletion time than the job that asks. Without a record, the project
	 * is due.
	 */
	async startDeletion(): Promise<'delete' | 'claimed' | 'postponed'> {
		const stored = await this.ctx.storage.get<number | string>(['outcome', 'deleteAt']);
		if (stored.get('outcome') === 'claimed') {
			return 'claimed';
		}
		return isPostponed(stored.get('deleteAt') as number | undefined) ? 'postponed' : 'delete';
	}

	/** Replaces the times, which no longer apply. */
	async storeOutcome(outcome: ProjectOutcome): Promise<void> {
		await this.ctx.storage.delete(['deleteAt', 'claimLinkEndsAt']);
		await this.ctx.storage.put('outcome', outcome);
		await this.ctx.storage.setAlarm(Date.now() + OUTCOME_RETENTION_MS);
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
