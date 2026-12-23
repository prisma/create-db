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

/**
 * One per project, named after it: holds the time its delete workflow sleeps
 * until, so the claim page can show it. Nothing else is kept, and the record
 * removes itself at that time.
 */
export class ProjectExpiry extends DurableObject {
	async store(deleteAt: number): Promise<void> {
		await this.ctx.storage.put('deleteAt', deleteAt);
		await this.ctx.storage.setAlarm(deleteAt);
	}

	async read(): Promise<number | null> {
		return (await this.ctx.storage.get<number>('deleteAt')) ?? null;
	}

	async alarm(): Promise<void> {
		await this.ctx.storage.deleteAll();
	}
}
