import { describe, it, expect, vi, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import CreateDbWorker, { handler as worker } from '../src/index';
import {
	CONFIRM_MS,
	DELETING_MS,
	KEEP_MS,
	OUTCOME_RETENTION_MS,
	ProjectExpiry,
	RECORD_GRACE_MS,
	projectRecord,
	recordDeletion,
	toDeletionDate,
	withDeletionDate,
	withMember,
} from '../src/project-expiry';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const namespace = (env as unknown as { PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry> }).PROJECT_EXPIRY;

const createDbWorker = () => new CreateDbWorker(createExecutionContext(), env as any);
const newProject = () => `proj_${crypto.randomUUID()}`;
const inAnHour = () => Math.ceil(Date.now() / 1000) * 1000 + HOUR_MS;
const open = (projectID: string, deleteAt = inAnHour(), proofHashes: string[] = []) =>
	projectRecord(namespace, projectID).open({ deleteAt, proofHashes });
const stored = (projectID: string) =>
	runInDurableObject(namespace.get(namespace.idFromName(projectID)), async (_, state) => Object.fromEntries(await state.storage.list()));
const alarmOf = (projectID: string) => runInDurableObject(projectRecord(namespace, projectID), (_, state) => state.storage.getAlarm());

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

	it('can be followed by another member', () => {
		expect(withMember(withDeletionDate('{"data":{"id":"proj_1"}}', deleteAt), 'agentOffer', 'email')).toBe(
			'{"data":{"id":"proj_1"},"deletionDate":"2026-10-30T12:48:58Z","agentOffer":"email"}',
		);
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

describe('a project that somebody asks to keep', () => {
	/** A project that is deleted in two days, and a clock that only moves when a test moves it. */
	async function project() {
		const now = Math.floor(Date.now() / 1000) * 1000 + 123;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		const id = newProject();
		const deleteAt = now - 123 + 2 * DAY_MS;
		await open(id, deleteAt, ['a']);
		return { id, now, clock, deleteAt, record: projectRecord(namespace, id), keepUntil: now - 123 + 1000 + KEEP_MS };
	}
	const yes = { noEvents: false };

	it('is deleted 30 days after the first yes, however often somebody asks again', async () => {
		const { id, now, clock, deleteAt, record, keepUntil } = await project();
		expect(KEEP_MS).toBe(30 * DAY_MS);

		expect(await record.keep(yes)).toEqual({ deleteAt: keepUntil, moved: true });
		const kept = { deleteAt: keepUntil, claimLinkEndsAt: deleteAt, proofHashes: ['a'], keepUntil, deleteAtBefore: deleteAt };
		expect(await stored(id)).toEqual({ ...kept, keepCalls: 1 });
		expect(await alarmOf(id)).toBe(keepUntil + RECORD_GRACE_MS);
		expect(await createDbWorker().getDeletionDate(id)).toBe(toDeletionDate(keepUntil));

		clock.mockReturnValue(now + 20 * DAY_MS);
		expect(await record.keep(yes)).toEqual({ deleteAt: keepUntil, moved: false });
		expect(await stored(id)).toEqual({ ...kept, keepCalls: 2 });
		expect(await alarmOf(id)).toBe(keepUntil + RECORD_GRACE_MS);
	});

	it('has its earlier deletion time again once every request was refused', async () => {
		const { id, deleteAt, record, keepUntil } = await project();
		await Promise.all([record.keep(yes), record.keep(yes)]);

		expect(await record.undoKeep()).toBeNull();
		expect(await record.read()).toBe(keepUntil);
		expect(await record.undoKeep()).toBe(deleteAt);
		expect(await stored(id)).toEqual({ deleteAt, claimLinkEndsAt: deleteAt, proofHashes: ['a'], keepUntil });
		expect(await alarmOf(id)).toBe(deleteAt + RECORD_GRACE_MS);

		// Nothing is left to take back.
		expect(await record.undoKeep()).toBeNull();
		expect(await record.read()).toBe(deleteAt);
	});

	it('gets the same 30 days again when a later request is accepted', async () => {
		const { now, clock, deleteAt, record, keepUntil } = await project();
		await record.keep(yes);
		await record.undoKeep();

		clock.mockReturnValue(now + DAY_MS);
		expect(await record.keep(yes)).toEqual({ deleteAt: keepUntil, moved: true });
		expect(await record.undoKeep()).toBe(deleteAt);
	});

	it('cannot be kept once it was claimed or deleted, or without a record', async () => {
		const { id, record } = await project();
		await createDbWorker().recordClaim(id);
		expect(await record.keep(yes)).toBeNull();
		expect(await record.undoKeep()).toBeNull();
		expect(await record.shortenTo(Date.now())).toBeNull();
		expect(await stored(id)).toEqual({ outcome: 'claimed', proofHashes: ['a'] });

		const deleted = await project();
		await recordDeletion(namespace, deleted.id);
		expect(await deleted.record.keep(yes)).toBeNull();

		const unknown = newProject();
		expect(await projectRecord(namespace, unknown).keep(yes)).toBeNull();
		expect(await projectRecord(namespace, unknown).undoKeep()).toBeNull();
		expect(await projectRecord(namespace, unknown).shortenTo(Date.now())).toBeNull();
		expect(await stored(unknown)).toEqual({});
	});

	it('cannot be kept while its deletion runs, but again when that deletion failed', async () => {
		const { id, clock, deleteAt, record } = await project();
		clock.mockReturnValue(deleteAt);
		expect(await record.startDeletion()).toBe('delete');
		expect(await stored(id)).toMatchObject({ deletingAt: deleteAt });

		clock.mockReturnValue(deleteAt + DELETING_MS - 1);
		expect(await record.keep(yes)).toBeNull();
		expect(await record.startConfirm()).toBe(false);
		expect(await stored(id)).toEqual({ deleteAt, claimLinkEndsAt: deleteAt, proofHashes: ['a'], deletingAt: deleteAt });

		clock.mockReturnValue(deleteAt + DELETING_MS);
		expect(await record.startConfirm()).toBe(true);
		expect(await record.keep(yes)).toMatchObject({ moved: true });
	});

	it('cannot be kept again once the 30 days are over, also while it waits for its deletion', async () => {
		const { id, clock, deleteAt, record, keepUntil } = await project();
		await record.keep(yes);
		await record.undoKeep();
		await record.keep(yes);
		const before = await stored(id);

		clock.mockReturnValue(keepUntil - 1);
		expect(await record.keep(yes)).toEqual({ deleteAt: keepUntil, moved: false });
		expect(await record.undoKeep()).toBeNull();
		clock.mockReturnValue(keepUntil);
		expect(await record.keep(yes)).toBeNull();
		expect(await stored(id)).toEqual(before);
		expect(before).toMatchObject({ deleteAt: keepUntil, deleteAtBefore: deleteAt });
	});

	it('keeps its events off once somebody asked with telemetry off', async () => {
		const { id, record } = await project();
		expect((await record.readDates()).noEvents).toBe(false);
		await record.keep({ noEvents: true });
		await record.keep(yes);
		await record.undoKeep();
		await record.undoKeep();
		expect((await record.readDates()).noEvents).toBe(true);

		await createDbWorker().recordClaim(id);
		expect(await stored(id)).toEqual({ outcome: 'claimed', proofHashes: ['a'], noEvents: true });
		expect(await record.readDates()).toEqual({ deleteAt: null, claimLinkEndsAt: null, noEvents: true });
	});

	it('has at most the shorter time after somebody said that it was not them', async () => {
		const { id, now, record, keepUntil } = await project();
		await record.keep(yes);
		const inThreeDays = now - 123 + 3 * DAY_MS;

		expect(await record.shortenTo(inThreeDays)).toBe(inThreeDays);
		expect(await stored(id)).toMatchObject({ deleteAt: inThreeDays, deleteAtBefore: inThreeDays, keepCalls: 0, keepUntil });
		expect(await alarmOf(id)).toBe(inThreeDays + RECORD_GRACE_MS);
		// A refusal that arrives late has nothing to take back.
		expect(await record.undoKeep()).toBeNull();
		// It never gives a project more time.
		expect(await record.shortenTo(inThreeDays + DAY_MS)).toBeNull();
		expect(await record.read()).toBe(inThreeDays);

		// A request that is refused changes nothing, one that is accepted brings the 30 days back.
		await record.keep(yes);
		expect(await record.undoKeep()).toBe(inThreeDays);
		expect(await record.keep(yes)).toEqual({ deleteAt: keepUntil, moved: true });
	});

	describe('while a code is checked', () => {
		it('waits with its deletion, for ten minutes', async () => {
			const { id, clock, deleteAt, record } = await project();
			clock.mockReturnValue(deleteAt - MINUTE_MS);
			expect(await record.startConfirm()).toBe(true);
			expect(await stored(id)).toMatchObject({ deleteAt, confirmingUntil: deleteAt - MINUTE_MS + CONFIRM_MS });

			clock.mockReturnValue(deleteAt - MINUTE_MS + CONFIRM_MS - 1);
			expect(await record.startDeletion()).toBe('postponed');
			expect(await stored(id)).not.toHaveProperty('deletingAt');
			clock.mockReturnValue(deleteAt - MINUTE_MS + CONFIRM_MS);
			expect(await record.startDeletion()).toBe('delete');
		});

		it('no longer waits an hour after its deletion time, however many codes are checked', async () => {
			const { clock, deleteAt, record } = await project();
			let time = deleteAt - DAY_MS;
			for (; time < deleteAt + HOUR_MS; time += 5 * MINUTE_MS) {
				clock.mockReturnValue(time);
				expect(await record.startConfirm()).toBe(true);
				expect(await record.startDeletion()).toBe('postponed');
			}
			clock.mockReturnValue(deleteAt + HOUR_MS);
			expect(await record.startConfirm()).toBe(true);
			expect(await record.startDeletion()).toBe('delete');
		});

		it('goes on for a claimed project and for one without a record, and writes nothing', async () => {
			const { id, record } = await project();
			await createDbWorker().recordClaim(id);
			expect(await record.startConfirm()).toBe(true);
			expect(await stored(id)).toEqual({ outcome: 'claimed', proofHashes: ['a'] });

			const unknown = newProject();
			expect(await projectRecord(namespace, unknown).startConfirm()).toBe(true);
			expect(await stored(unknown)).toEqual({});
		});

		it('does not go on for a deleted project', async () => {
			const { id, record } = await project();
			await recordDeletion(namespace, id);
			expect(await record.startConfirm()).toBe(false);
		});
	});

	it('tells only a right proof what became of the project', async () => {
		const { id, clock, deleteAt, record } = await project();
		expect(await record.checkProof(['a'])).toBe('ok');
		expect(await record.checkProof(['b', 'a'])).toBe('ok');
		expect(await record.checkProof(['b'])).toBe('failed');
		expect(await record.checkProof([])).toBe('failed');
		expect(await projectRecord(namespace, newProject()).checkProof(['a'])).toBe('failed');

		clock.mockReturnValue(deleteAt);
		expect(await record.checkProof(['a'])).toBe('ok');
		await record.startDeletion();
		expect(await record.checkProof(['a'])).toBe('gone');
		expect(await record.checkProof(['b'])).toBe('failed');
		clock.mockReturnValue(deleteAt + DELETING_MS);
		expect(await record.checkProof(['a'])).toBe('ok');

		await recordDeletion(namespace, id);
		expect(await record.checkProof(['a'])).toBe('gone');
		expect(await record.checkProof(['b'])).toBe('failed');

		const claimed = await project();
		await createDbWorker().recordClaim(claimed.id);
		expect(await claimed.record.checkProof(['a'])).toBe('claimed');
		expect(await claimed.record.checkProof(['b'])).toBe('failed');
	});

	it('has a claim link that ends on the first deletion time, and never works again', async () => {
		const { id, clock, deleteAt, record, keepUntil } = await project();
		const linkEnd = () => createDbWorker().getClaimLinkEnd(id);
		expect(await linkEnd()).toBeNull();
		expect(await record.readDates()).toEqual({ deleteAt, claimLinkEndsAt: deleteAt, noEvents: false });

		await record.keep(yes);
		expect(await linkEnd()).toBe(toDeletionDate(deleteAt));
		expect(await createDbWorker().getClaimLinkEnd(id.replace('proj_', ''))).toBe(toDeletionDate(deleteAt));
		expect(await record.readDates()).toEqual({ deleteAt: keepUntil, claimLinkEndsAt: deleteAt, noEvents: false });

		// The later deletion time has come, but the project is still there.
		clock.mockReturnValue(keepUntil + HOUR_MS);
		expect(await linkEnd()).toBe(toDeletionDate(deleteAt));
		expect(await record.readDates()).toEqual({ deleteAt: null, claimLinkEndsAt: deleteAt, noEvents: false });

		clock.mockReturnValue(deleteAt - DAY_MS);
		await record.undoKeep();
		expect(await linkEnd()).toBeNull();
		expect(await createDbWorker().getClaimLinkEnd(newProject())).toBeNull();
		expect(await createDbWorker().getClaimLinkEnd('')).toBeNull();
	});
});

describe('storing an outcome', () => {
	it('says whether it is new, and a repeat does not keep the record longer', async () => {
		const projectID = newProject();
		const record = projectRecord(namespace, projectID);
		await open(projectID, inAnHour(), ['a']);
		await record.keep({ noEvents: false });
		await record.startConfirm();

		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		expect(await record.storeOutcome('claimed')).toBe(true);
		expect(await stored(projectID)).toEqual({ outcome: 'claimed', proofHashes: ['a'] });

		clock.mockReturnValue(now + DAY_MS);
		expect(await record.storeOutcome('claimed')).toBe(false);
		expect(await alarmOf(projectID)).toBe(now + OUTCOME_RETENTION_MS);
	});
});
