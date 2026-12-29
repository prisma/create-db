import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { DeleteDbWorkflow } from '../src/delete-workflow';
import { DeleteStaleProjectsWorkflow } from '../src/delete-stale-workflow';
import { clickObjectName } from '../src/freebuff-click';
import { RECORD_GRACE_MS } from '../src/project-expiry';
import {
	bindings,
	callFromPage,
	confirmKeep,
	createDatabase,
	DAY_MS,
	declined,
	giveEnv,
	HOUR_MS,
	makeEnv,
	MINUTE_MS,
	moved,
	openLink,
	platformError,
	randomId,
	requestKeep,
	send,
	startServices,
	type Services,
	type TestEnv,
} from './keep-helpers';

/**
 * The life of a database with the real record, delete workflow and sweep. Time
 * goes by as in production: a workflow wakes up at its time, an alarm goes off
 * at its time, and the sweep runs once a day.
 */

type SleepingWorkflow = { projectID: string; deleteAt: number };

let services: Services;
let testEnv: TestEnv;
let now: number;
let sleeping: SleepingWorkflow[];
let nextSweep: number;
let sweeps: number;
/** The objects whose alarms go off. */
let objects: DurableObjectStub[];

beforeEach(() => {
	services = startServices();
	sleeping = [];
	testEnv = makeEnv({ DELETE_DB_WORKFLOW: { create: async ({ params }: { params: SleepingWorkflow }) => void sleeping.push(params) } });
	now = Math.floor(Date.now() / 1000) * 1000;
	nextSweep = now + 20 * HOUR_MS;
	sweeps = 0;
	vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
	vi.restoreAllMocks();
});

const steps = { sleepUntil: async () => {}, do: (_: string, callback: () => Promise<unknown>) => callback() };

async function wakeUp(workflow: SleepingWorkflow) {
	sleeping = sleeping.filter((other) => other !== workflow);
	await DeleteDbWorkflow.prototype.run.call({ env: testEnv } as any, { payload: workflow } as any, steps as any);
}

async function sweep() {
	sweeps++;
	nextSweep += DAY_MS;
	await DeleteStaleProjectsWorkflow.prototype.run.call({ env: testEnv } as any, {} as any, steps as any);
}

/** Lets everything happen that happens until then, in its order. `often` runs every nine minutes. */
async function passTime(until: number, often?: () => Promise<unknown>) {
	let nextCall = often ? now : Infinity;
	for (;;) {
		const alarms = await Promise.all(objects.map((object) => runInDurableObject(object, (_, state) => state.storage.getAlarm())));
		const [next] = [
			...sleeping.map((workflow) => ({ at: workflow.deleteAt, run: () => wakeUp(workflow) })),
			...objects.map((object, index) => ({ at: alarms[index] ?? Infinity, run: () => runDurableObjectAlarm(object) })),
			{ at: nextSweep, run: sweep },
			{ at: nextCall, run: async () => ((nextCall += 9 * MINUTE_MS), often?.()) },
		].sort((a, b) => a.at - b.at);
		if (next!.at > until) {
			now = until;
			return;
		}
		now = Math.max(now, next!.at);
		await next!.run();
	}
}

const exists = (id: string) => services.projects.has(id);
const deletions = () => services.calls.filter(({ method }) => method === 'DELETE');

async function newDatabase(body: Record<string, unknown> = {}) {
	const database = await createDatabase(services, testEnv, body);
	objects = [database.record];
	return database;
}

describe('a database that nobody asks to keep', () => {
	it('is deleted on its first deletion time, and a late request learns that it is gone', async () => {
		const database = await newDatabase();
		await passTime(database.deleteAt - 2 * MINUTE_MS);
		expect(exists(database.id)).toBe(true);
		await passTime(database.deleteAt);
		expect(exists(database.id)).toBe(false);

		await passTime(database.deleteAt + DAY_MS + HOUR_MS);
		expect((await requestKeep(database, testEnv)).json().error).toBe('database_gone');
		expect((await confirmKeep(database, testEnv)).json().error).toBe('database_gone');
		expect(services.platformCalls()).toEqual([]);
	});
});

describe('a database that somebody asks to keep', () => {
	it('outlives its first workflow, the old alarm of its record and every sweep, and is deleted on the new date', async () => {
		const database = await newDatabase();
		await passTime(now + DAY_MS);
		const keepUntil = Date.parse((await requestKeep(database, testEnv)).json().deletionDate);
		expect(keepUntil).toBe(now + 30 * DAY_MS);

		await passTime(database.deleteAt + RECORD_GRACE_MS);
		// The alarm goes off once more at the time it had before the request.
		await runDurableObjectAlarm(database.record);
		expect(await database.record.read()).toBe(keepUntil);

		await passTime(keepUntil - 2 * MINUTE_MS);
		expect(sweeps).toBeGreaterThanOrEqual(30);
		expect(sleeping).toEqual([expect.objectContaining({ projectID: database.id, deleteAt: keepUntil })]);
		expect(deletions()).toEqual([]);

		await passTime(keepUntil);
		expect(exists(database.id)).toBe(false);
		expect(await database.record.readOutcome()).toBe('deleted');
	});

	it('is deleted by the next sweep when the workflow for the new date never started', async () => {
		const database = await newDatabase();
		const failing = makeEnv({ DELETE_DB_WORKFLOW: { create: () => Promise.reject(new Error('unavailable')) } });
		const keepUntil = Date.parse((await requestKeep(database, failing)).json().deletionDate);
		await passTime(keepUntil);
		expect(exists(database.id)).toBe(true);
		await passTime(nextSweep);
		expect(exists(database.id)).toBe(false);
	});

	it('is deleted on its first deletion time after all when the platform refuses', async () => {
		const database = await newDatabase();
		await passTime(now + DAY_MS);
		services.platform.request = () => platformError('invalid-email', 422);
		await requestKeep(database, testEnv);
		await passTime(database.deleteAt - 2 * MINUTE_MS);
		expect(exists(database.id)).toBe(true);
		await passTime(database.deleteAt);
		expect(exists(database.id)).toBe(false);
	});

	it('is deleted three days after somebody said that it was not them', async () => {
		const database = await newDatabase();
		await requestKeep(database, testEnv);
		await passTime(now + 10 * DAY_MS);
		services.platform.read = () => openLink(database.id);
		services.platform.decline = () => declined(database.id);
		const declinedAt = now;
		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');

		await passTime(declinedAt + 3 * DAY_MS - 2 * MINUTE_MS);
		expect(exists(database.id)).toBe(true);
		await passTime(declinedAt + 3 * DAY_MS);
		expect(exists(database.id)).toBe(false);
	});
});

describe('codes around the deletion time', () => {
	it('do not keep a database when they are wrong, however many come', async () => {
		const database = await newDatabase();
		services.platform.confirm = () => platformError('wrong-code', 422, { attemptsLeft: 1 });
		await passTime(database.deleteAt - DAY_MS);
		const tryCode = () => confirmKeep(database, testEnv);

		await passTime(database.deleteAt + HOUR_MS, tryCode);
		// Its own workflow found a code being checked, and ended.
		expect(sleeping).toEqual([]);
		expect(exists(database.id)).toBe(true);
		await passTime(nextSweep, tryCode);
		expect(exists(database.id)).toBe(false);
		expect((await tryCode()).json().error).toBe('database_gone');
	});

	it('keep the database when the right one comes a minute before', async () => {
		const database = await newDatabase();
		await passTime(database.deleteAt - MINUTE_MS);
		services.platform.confirm = async ({ projectId }) => {
			// The deletion time comes while the platform makes the account.
			await passTime(database.deleteAt + MINUTE_MS);
			return moved(projectId);
		};
		expect((await confirmKeep(database, testEnv)).json().state).toBe('kept');

		await passTime(database.deleteAt + 60 * DAY_MS);
		expect(deletions()).toEqual([]);
		expect(await database.record.readOutcome()).toBe('claimed');
	});
});

it.each([
	['', false],
	[', and the first try to keep it stopped half-way', true],
])('reports the claim of a database from a Freebuff ad also when it is kept on the fifth day%s', async (_, stoppedHalfWay) => {
	const clickId = `bfc_${randomId()}`;
	const workspaceId = randomId();
	const isLinked = async () =>
		(await send(`/freebuff/workspaces/${workspaceId}`, { method: 'GET', body: undefined }, testEnv)).json().freebuff;
	const database = await newDatabase({ freebuffClickId: clickId });

	const clicks = bindings.FREEBUFF_CLICK;
	const click = clicks.get(clicks.idFromName(database.id));
	objects.push(click, clicks.get(clicks.idFromName(clickObjectName(clickId))));
	await giveEnv(click, { FREEBUFF_CLICK: clicks, FREEBUFF_CONVERSION_API_KEY: 'freebuff-key' });

	await passTime(now + 2 * DAY_MS);
	if (stoppedHalfWay) {
		await database.record.keep({ noEvents: false });
	}
	await requestKeep(database, testEnv);
	await passTime(now + 3 * DAY_MS);
	expect(await isLinked()).toBe(false);
	services.platform.confirm = ({ projectId }) => moved(projectId, { workspaceId: `wksp_${workspaceId}` });
	await confirmKeep(database, testEnv);

	const reports = services.calls.filter(({ url }) => url.startsWith('https://freebuff.com/'));
	expect(reports.map(({ body }) => body)).toEqual([
		{
			clickId,
			eventType: 'signup_completed',
			eventId: `signup_completed:prisma:${database.id}`,
			occurredAt: expect.any(String),
		},
	]);
	expect(await isLinked()).toBe(true);
});
