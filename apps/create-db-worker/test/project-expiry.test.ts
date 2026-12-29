import { describe, it, expect, vi, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import CreateDbWorker, { handler as worker } from '../src/index';
import {
	OUTCOME_RETENTION_MS,
	ProjectExpiry,
	RECORD_GRACE_MS,
	projectRecord,
	recordDeletion,
	toDeletionDate,
	withDeletionDate,
} from '../src/project-expiry';

const HOUR_MS = 60 * 60 * 1000;
const namespace = (env as unknown as { PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry> }).PROJECT_EXPIRY;

const createDbWorker = () => new CreateDbWorker(createExecutionContext(), env as any);
const newProject = () => `proj_${crypto.randomUUID()}`;
const inAnHour = () => Math.ceil(Date.now() / 1000) * 1000 + HOUR_MS;
const open = (projectID: string, deleteAt = inAnHour(), proofHashes: string[] = []) =>
	projectRecord(namespace, projectID).open({ deleteAt, proofHashes });
const stored = (projectID: string) =>
	runInDurableObject(namespace.get(namespace.idFromName(projectID)), async (_, state) => Object.fromEntries(await state.storage.list()));

afterEach(() => {
	vi.restoreAllMocks();
});

describe('toDeletionDate', () => {
	it('is ISO 8601 UTC to the second', () => {
		expect(toDeletionDate(Date.UTC(2026, 9, 30, 12, 48, 58))).toBe('2026-10-30T12:48:58Z');
		expect(toDeletionDate(Date.UTC(2027, 0, 1, 0, 0, 0))).toBe('2027-01-01T00:00:00Z');
	});
});

describe('withDeletionDate', () => {
	const deleteAt = Date.UTC(2026, 9, 30, 12, 48, 58);

	it('adds the time next to the project, for both shapes of the answer', () => {
		expect(JSON.parse(withDeletionDate('{"data":{"id":"proj_1","database":{"name":"n"}}}', deleteAt))).toEqual({
			data: { id: 'proj_1', database: { name: 'n' } },
			deletionDate: '2026-10-30T12:48:58Z',
		});
		expect(JSON.parse(withDeletionDate('{"id":"proj_1"}', deleteAt))).toEqual({
			id: 'proj_1',
			deletionDate: '2026-10-30T12:48:58Z',
		});
	});

	it('changes no other byte of the answer', () => {
		// Serialising it again would round the number and drop the spacing.
		const text = '{ "data": {"id":"proj_1","size":12345678901234567890, "note":"a } in text"} }\n';
		expect(withDeletionDate(text, deleteAt)).toBe(
			'{ "data": {"id":"proj_1","size":12345678901234567890, "note":"a } in text"} ,"deletionDate":"2026-10-30T12:48:58Z"}\n',
		);
	});

	it('wins over a deletion time the answer already had', () => {
		expect(JSON.parse(withDeletionDate('{"id":"proj_1","deletionDate":"1999-01-01T00:00:00Z"}', deleteAt)).deletionDate).toBe(
			'2026-10-30T12:48:58Z',
		);
	});

	it('leaves an answer without a project as it is', () => {
		for (const text of ['', 'not json', 'null', '[]', '42', '{"error":{"message":"no"}}', '{"data":{"id":""}}', '{"id":7}']) {
			expect(withDeletionDate(text, deleteAt)).toBe(text);
		}
	});
});

describe('getDeletionDate', () => {
	async function create(projectID: string, body: Record<string, unknown> = {}) {
		const workflow = { create: vi.fn().mockResolvedValue(undefined) };
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: { id: projectID } }), { status: 201 }));
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request('https://worker.example.com/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1', name: 'my-db', ...body }),
				headers: { 'Content-Type': 'application/json' },
			}),
			{
				...env,
				INTEGRATION_TOKEN: 'test-token',
				CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
				PROGRAMMATIC_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
				CREATE_DB_DATASET: { writeDataPoint: vi.fn().mockResolvedValue(undefined) },
				DELETE_DB_WORKFLOW: workflow,
				DELETE_STALE_WORKFLOW: { create: vi.fn().mockResolvedValue(undefined) },
			} as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		return {
			deletionDate: (await response.json<{ deletionDate: string }>()).deletionDate,
			deleteAt: workflow.create.mock.calls[0][0].params.deleteAt as number,
		};
	}

	it('returns the time POST /create answered and scheduled', async () => {
		const projectID = newProject();
		const before = Date.now();
		const { deletionDate, deleteAt } = await create(projectID, { ttlMs: 2 * HOUR_MS });

		expect(await createDbWorker().getDeletionDate(projectID)).toBe(deletionDate);
		expect(Date.parse(deletionDate)).toBe(deleteAt);
		expect(deleteAt).toBeGreaterThanOrEqual(before + 2 * HOUR_MS);
		expect(deleteAt).toBeLessThan(Date.now() + 2 * HOUR_MS + 1000);
		expect(await stored(projectID)).toEqual({ deleteAt, claimLinkEndsAt: deleteAt, proofHashes: [] });
	});

	it('finds the record also for an id without its prefix', async () => {
		const projectID = newProject();
		const deleteAt = inAnHour();
		await open(projectID, deleteAt);
		const bareID = projectID.replace('proj_', '');

		expect(await createDbWorker().getDeletionDate(bareID)).toBe(toDeletionDate(deleteAt));
		await createDbWorker().recordClaim(bareID);
		expect(await createDbWorker().getProjectOutcome(bareID)).toBe('claimed');
		expect(await createDbWorker().getProjectOutcome(projectID)).toBe('claimed');
	});

	it('is null for a project without a record', async () => {
		expect(await createDbWorker().getDeletionDate(newProject())).toBeNull();
		expect(await createDbWorker().getDeletionDate('')).toBeNull();
	});

	it('keeps no record of a creation that failed', async () => {
		const projectID = newProject();
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: { id: projectID } }), { status: 500 }));
		const ctx = createExecutionContext();
		await worker.fetch(
			new Request('https://worker.example.com/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1', name: 'my-db' }),
			}),
			{
				...env,
				CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
				CREATE_DB_DATASET: { writeDataPoint: vi.fn().mockResolvedValue(undefined) },
				DELETE_DB_WORKFLOW: { create: vi.fn().mockResolvedValue(undefined) },
			} as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(await createDbWorker().getDeletionDate(projectID)).toBeNull();
	});

	it('forgets the time once it has come, and the record a day later', async () => {
		const projectID = newProject();
		const stub = namespace.get(namespace.idFromName(projectID));
		const deleteAt = inAnHour();
		await open(projectID, deleteAt);

		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(deleteAt + RECORD_GRACE_MS);
		expect(await createDbWorker().getDeletionDate(projectID)).toBe(toDeletionDate(deleteAt));

		// At the deletion time itself, before the alarm has run.
		const clock = vi.spyOn(Date, 'now').mockReturnValue(deleteAt);
		expect(await createDbWorker().getDeletionDate(projectID)).toBeNull();
		clock.mockReturnValue(deleteAt + RECORD_GRACE_MS);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		clock.mockRestore();

		expect(await stored(projectID)).toEqual({});
		expect(await createDbWorker().getDeletionDate(projectID)).toBeNull();
	});

	it('is null once the time has come, also when the record still runs the older code', async () => {
		const read = vi.fn().mockResolvedValue(Date.now());
		const olderRecords = { idFromName: (name: string) => name, get: () => ({ read }) };
		const createDb = new CreateDbWorker(createExecutionContext(), { ...env, PROJECT_EXPIRY: olderRecords } as any);

		expect(await createDb.getDeletionDate(newProject())).toBeNull();
		const deleteAt = inAnHour();
		read.mockResolvedValue(deleteAt);
		expect(await createDb.getDeletionDate(newProject())).toBe(toDeletionDate(deleteAt));
	});
});

describe('getProjectOutcome', () => {
	const stubFor = (projectID: string) => namespace.get(namespace.idFromName(projectID));

	it('is null until the project was claimed or deleted', async () => {
		const projectID = newProject();
		expect(await createDbWorker().getProjectOutcome(projectID)).toBeNull();
		await open(projectID);
		expect(await createDbWorker().getProjectOutcome(projectID)).toBeNull();
		expect(await createDbWorker().getProjectOutcome('')).toBeNull();
	});

	it('replaces the deletion time of a claimed project, and outlives it', async () => {
		const projectID = newProject();
		const stub = stubFor(projectID);
		const deleteAt = inAnHour();
		await open(projectID, deleteAt, ['a']);

		const before = Date.now();
		await createDbWorker().recordClaim(projectID);

		expect(await createDbWorker().getProjectOutcome(projectID)).toBe('claimed');
		expect(await createDbWorker().getDeletionDate(projectID)).toBeNull();
		expect(await stored(projectID)).toEqual({ outcome: 'claimed', proofHashes: ['a'] });
		// The alarm at the deletion time is replaced, so it cannot erase the outcome.
		const alarm = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
		expect(alarm).toBeGreaterThanOrEqual(before + OUTCOME_RETENTION_MS);
		expect(alarm).toBeGreaterThan(deleteAt);

		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await stored(projectID)).toEqual({});
		expect(await createDbWorker().getProjectOutcome(projectID)).toBeNull();
	});

	it('records a claim for a project without a deletion time, and nothing without a project', async () => {
		const projectID = newProject();
		await createDbWorker().recordClaim(projectID);
		expect(await createDbWorker().getProjectOutcome(projectID)).toBe('claimed');
		await expect(createDbWorker().recordClaim('')).resolves.toBeUndefined();
	});

	it('is deleted after a deletion, also once the record has removed itself', async () => {
		const projectID = newProject();
		const deleteAt = inAnHour();
		await open(projectID, deleteAt);

		const clock = vi.spyOn(Date, 'now').mockReturnValue(deleteAt + RECORD_GRACE_MS);
		await runDurableObjectAlarm(stubFor(projectID));
		clock.mockRestore();
		expect(await stored(projectID)).toEqual({});

		await recordDeletion(namespace, projectID);
		expect(await createDbWorker().getProjectOutcome(projectID)).toBe('deleted');
	});

	it('never fails a deletion that could not be recorded', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		await expect(recordDeletion(undefined as any, 'proj_1')).resolves.toBeUndefined();
		expect(error).toHaveBeenCalledWith('Error recording a deletion');
	});
});

describe('ProjectExpiry', () => {
	it('keeps the record while its time lies ahead, also when its alarm was set for an earlier one', async () => {
		const projectID = newProject();
		const stub = projectRecord(namespace, projectID);
		const deleteAt = inAnHour();
		// As a version without the grace period stored it.
		await runInDurableObject(stub, async (_, state) => {
			await state.storage.put('deleteAt', deleteAt);
			await state.storage.setAlarm(deleteAt);
		});
		const clock = vi.spyOn(Date, 'now').mockReturnValue(deleteAt);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		clock.mockRestore();

		expect(await stored(projectID)).toEqual({ deleteAt });
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(deleteAt + RECORD_GRACE_MS);
	});

	it('does not open again after a claim', async () => {
		const projectID = newProject();
		await createDbWorker().recordClaim(projectID);
		await open(projectID);
		expect(await stored(projectID)).toEqual({ outcome: 'claimed' });
	});

	it('takes the proofs of six connection strings, and none without a deletion time', async () => {
		const projectID = newProject();
		const record = projectRecord(namespace, projectID);
		expect(await record.addProofHash('early')).toBe(false);

		await open(projectID, inAnHour(), ['1']);
		for (const hash of ['2', '3', '4', '5', '6']) {
			expect(await record.addProofHash(hash)).toBe(true);
		}
		expect(await record.addProofHash('7')).toBe(false);
		expect((await stored(projectID)).proofHashes).toEqual(['1', '2', '3', '4', '5', '6']);

		await createDbWorker().recordClaim(projectID);
		expect(await record.addProofHash('late')).toBe(false);
	});

	it('lets a deletion go on only when the time has come and nobody claimed the project', async () => {
		const projectID = newProject();
		const record = projectRecord(namespace, projectID);
		expect(await record.startDeletion()).toBe('delete');
		expect(await stored(projectID)).toEqual({});

		const deleteAt = inAnHour();
		await open(projectID, deleteAt);
		expect(await record.startDeletion()).toBe('postponed');

		const clock = vi.spyOn(Date, 'now');
		for (const [now, decision] of [
			[deleteAt - 61_000, 'postponed'],
			[deleteAt - 60_000, 'delete'],
			[deleteAt + HOUR_MS, 'delete'],
		] as const) {
			clock.mockReturnValue(now);
			expect(await record.startDeletion()).toBe(decision);
		}
		clock.mockRestore();

		await createDbWorker().recordClaim(projectID);
		expect(await record.startDeletion()).toBe('claimed');
	});
});
