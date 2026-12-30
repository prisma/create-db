import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import CreateDbWorker, { handler as worker } from '../src/index';
import { ATTRIBUTION_WINDOW_MS, FreebuffClick, clickObjectName, parseFreebuffClickId, workspaceObjectName } from '../src/freebuff-click';

const CLICK_ID = 'bfc_1.signed-click.id';
const FREEBUFF_URL = 'https://freebuff.com/api/advertisers/conversions';

const namespace = env.FREEBUFF_CLICK as DurableObjectNamespace<FreebuffClick>;
let projectCount = 0;

/** A fresh project per test, with or without a Freebuff API key. */
function click({ apiKey = 'fbadv_test_key' }: { apiKey?: string | null } = {}) {
	const stub = namespace.get(namespace.idFromName(`proj_${++projectCount}_${crypto.randomUUID()}`));
	const withKey = <T>(run: (instance: FreebuffClick) => Promise<T>) =>
		runInDurableObject(stub, (instance: FreebuffClick) => {
			(instance as unknown as { env: Record<string, unknown> }).env = {
				FREEBUFF_CLICK: namespace,
				FREEBUFF_CONVERSION_API_KEY: apiKey ?? undefined,
			};
			return run(instance);
		});
	return {
		stub,
		store: (expiresAt = Date.now() + 60 * 60_000) => withKey((instance) => instance.store(CLICK_ID, expiresAt)),
		reportClaim: (projectID = 'proj_1') => withKey((instance) => instance.reportClaim(projectID)),
		linkWorkspace: (workspaceId: string) => withKey((instance) => instance.linkWorkspace('proj_1', workspaceId)),
		reportSubscription: (paidAt = '2026-12-20T10:00:00.000Z') =>
			withKey((instance) => instance.reportSubscription('proj_1', paidAt)),
		/** Runs the alarm at the time it is set for. */
		alarm: async () => {
			const time = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
			vi.spyOn(Date, 'now').mockReturnValue(time ?? Date.now());
			await withKey((instance) => instance.alarm());
		},
		stored: () => runInDurableObject(stub, async (_, state) => Object.fromEntries(await state.storage.list())),
		alarmTime: () => runInDurableObject(stub, (_, state) => state.storage.getAlarm()),
	};
}

function freebuffAnswers(...responses: Array<Response | Error>) {
	const fetchMock = vi.spyOn(globalThis, 'fetch');
	for (const response of responses) {
		if (response instanceof Error) {
			fetchMock.mockRejectedValueOnce(response);
		} else {
			fetchMock.mockResolvedValueOnce(response);
		}
	}
	return fetchMock;
}

const sentBody = (fetchMock: ReturnType<typeof freebuffAnswers>, call = 0) =>
	JSON.parse((fetchMock.mock.calls[call]?.[1] as RequestInit).body as string);

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('parseFreebuffClickId', () => {
	it('keeps a well-formed click id exactly as received, up to 512 characters', () => {
		const longest = `bfc_${'a'.repeat(508)}`;
		expect(parseFreebuffClickId(CLICK_ID)).toBe(CLICK_ID);
		expect(parseFreebuffClickId(longest)).toBe(longest);
	});

	it('drops a value that is too long, malformed or not a string', () => {
		expect(parseFreebuffClickId(`bfc_${'a'.repeat(509)}`)).toBeUndefined();
		expect(parseFreebuffClickId('not-a-click-id')).toBeUndefined();
		expect(parseFreebuffClickId('bfc_has space')).toBeUndefined();
		expect(parseFreebuffClickId(` ${CLICK_ID}`)).toBeUndefined();
		expect(parseFreebuffClickId(42)).toBeUndefined();
		expect(parseFreebuffClickId(undefined)).toBeUndefined();
	});
});

describe('FreebuffClick', () => {
	it('reports a claim once, with the stored click id and a stable event id', async () => {
		const fetchMock = freebuffAnswers(Response.json({ accepted: true, campaignId: 'c1' }));
		const project = click();
		await project.store();

		expect(await project.reportClaim('proj_1')).toBe('reported');

		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(FREEBUFF_URL);
		expect(init.headers).toEqual({
			Authorization: 'Bearer fbadv_test_key',
			'Content-Type': 'application/json',
		});
		expect(sentBody(fetchMock)).toEqual({
			clickId: CLICK_ID,
			eventType: 'signup_completed',
			eventId: 'signup_completed:prisma:proj_1',
			occurredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
		});

		expect(await project.reportClaim('proj_1')).toBe('no-click');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('treats a conversion Freebuff already holds as reported', async () => {
		freebuffAnswers(Response.json({ accepted: true, deduped: true }));
		const project = click();
		await project.store();

		expect(await project.reportClaim()).toBe('reported');
	});

	it('keeps the click id of a claimed database for 30 days, then deletes it', async () => {
		freebuffAnswers(Response.json({ accepted: true }));
		const project = click();
		const before = Date.now();
		await project.store();
		await project.reportClaim();

		expect(await project.stored()).toMatchObject({ clickId: CLICK_ID });
		expect(await project.alarmTime()).toBeGreaterThanOrEqual(before + ATTRIBUTION_WINDOW_MS);
		expect(await project.alarmTime()).toBeLessThan(before + ATTRIBUTION_WINDOW_MS + 60_000);

		await project.alarm();
		expect(await project.stored()).toEqual({});
		expect(await project.reportSubscription()).toBe('no-click');
	});

	it('reports the first payment once, with its own event id, then deletes the click id', async () => {
		const fetchMock = freebuffAnswers(Response.json({ accepted: true }), Response.json({ accepted: true, deduped: true }));
		const project = click();
		await project.store();
		await project.reportClaim();

		expect(await project.reportSubscription('2026-12-20T10:00:00.000Z')).toBe('reported');
		expect(sentBody(fetchMock, 1)).toEqual({
			clickId: CLICK_ID,
			eventType: 'subscription_started',
			eventId: 'subscription_started:prisma:proj_1',
			occurredAt: '2026-12-20T10:00:00.000Z',
		});
		expect(await project.stored()).toEqual({});
		expect(await project.reportSubscription('2027-01-20T10:00:00.000Z')).toBe('no-click');
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('waits for the retry time when a pending report is asked for again', async () => {
		const fetchMock = freebuffAnswers(new Response('down', { status: 503 }));
		const project = click();
		await project.store();

		expect(await project.reportClaim()).toBe('retrying');
		expect(await project.reportClaim()).toBe('retrying');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('deletes the click id at the end of the window even when a payment report is still retrying', async () => {
		freebuffAnswers(Response.json({ accepted: true }), new Response('down', { status: 503 }));
		const project = click();
		await project.store();
		await project.reportClaim();
		const windowEndsAt = (await project.alarmTime()) as number;

		const now = vi.spyOn(Date, 'now').mockReturnValue(windowEndsAt - 1_000);
		expect(await project.reportSubscription()).toBe('retrying');
		expect(await project.alarmTime()).toBe(windowEndsAt);

		now.mockReturnValue(windowEndsAt);
		await project.alarm();
		expect(await project.stored()).toEqual({});
	});

	it('still sends a claim report that was waiting for a retry before reports were stored separately', async () => {
		const fetchMock = freebuffAnswers(Response.json({ accepted: true }));
		const project = click();
		const conversion = {
			clickId: CLICK_ID,
			eventType: 'signup_completed',
			eventId: 'signup_completed:prisma:proj_old',
			occurredAt: '2026-12-10T10:00:00.000Z',
		};
		await runInDurableObject(project.stub, async (_, state) => {
			await state.storage.put({ clickId: CLICK_ID, conversion, attempts: 1 });
			await state.storage.setAlarm(Date.now() + 60_000);
		});

		await project.alarm();

		expect(sentBody(fetchMock)).toEqual(conversion);
		expect(await project.stored()).toMatchObject({ clickId: CLICK_ID });
		expect(await project.stored()).not.toHaveProperty('conversion');
	});

	const linkedProject = (workspaceId: string) =>
		namespace.get(namespace.idFromName(workspaceObjectName(workspaceId))).findProject();

	it.each([
		['before', true],
		['after', false],
	])('links the workspace when it is known %s Freebuff accepts the claim', async (_, linkFirst) => {
		freebuffAnswers(Response.json({ accepted: true }));
		const workspaceId = crypto.randomUUID();
		const project = click();
		await project.store();

		if (linkFirst) {
			await project.linkWorkspace(workspaceId);
			expect(await linkedProject(workspaceId)).toBeNull();
		}
		await project.reportClaim();
		if (!linkFirst) {
			await project.linkWorkspace(workspaceId);
		}

		expect(await linkedProject(workspaceId)).toBe('proj_1');
	});

	it('tries the link again when it could not be stored, without a second claim report', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const fetchMock = freebuffAnswers(Response.json({ accepted: true }));
		const workspaceId = crypto.randomUUID();
		const project = click();
		await project.store();
		await project.reportClaim();
		await runInDurableObject(project.stub, async (instance: FreebuffClick) => {
			(instance as unknown as { env: Record<string, unknown> }).env = {
				FREEBUFF_CLICK: { idFromName: (name: string) => name, get: () => ({ linkProject: () => Promise.reject(new Error('down')) }) },
			};
			await instance.linkWorkspace('proj_1', workspaceId);
		});
		expect(await linkedProject(workspaceId)).toBeNull();

		await project.alarm();

		expect(await linkedProject(workspaceId)).toBe('proj_1');
		expect(await project.stored()).toMatchObject({ clickId: CLICK_ID });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('does not link a workspace whose click id Freebuff refuses', async () => {
		freebuffAnswers(Response.json({ error: 'invalid_click_id' }, { status: 400 }));
		const workspaceId = crypto.randomUUID();
		const project = click();
		await project.store();
		await project.reportClaim();
		await project.linkWorkspace(workspaceId);

		expect(await linkedProject(workspaceId)).toBeNull();
	});

	it('retries the claim and the payment separately', async () => {
		const down = () => new Response('down', { status: 503 });
		const fetchMock = freebuffAnswers(down(), down(), Response.json({ accepted: true }), Response.json({ accepted: true }));
		const project = click();
		await project.store();

		expect(await project.reportClaim()).toBe('retrying');
		expect(await project.reportSubscription()).toBe('retrying');
		await project.alarm();
		if (await project.alarmTime()) {
			await project.alarm();
		}

		const sent = [2, 3].map((call) => sentBody(fetchMock, call).eventType);
		expect(sent.sort()).toEqual(['signup_completed', 'subscription_started']);
		expect(await project.stored()).toEqual({});
	});

	it('does not report a database that has no click id', async () => {
		const fetchMock = freebuffAnswers();

		const project = click();
		expect(await project.reportClaim()).toBe('no-click');
		expect(await project.stored()).toEqual({});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('does not report storing a click id as a conversion', async () => {
		const fetchMock = freebuffAnswers();
		const project = click();

		await project.store();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(await project.stored()).toMatchObject({ clickId: CLICK_ID });
	});

	it('deletes the click id of an unclaimed database when it expires', async () => {
		const fetchMock = freebuffAnswers();
		const project = click();
		const expiresAt = Date.now() + 30 * 60_000;
		await project.store(expiresAt);

		expect(await project.alarmTime()).toBe(expiresAt);
		await project.alarm();

		expect(await project.stored()).toEqual({});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		['a server error', new Response('down', { status: 503 })],
		['a rate limit', new Response('slow down', { status: 429 })],
		['a timeout', new DOMException('timed out', 'TimeoutError')],
	])('retries after %s with the same event id and time', async (_, failure) => {
		const fetchMock = freebuffAnswers(failure, Response.json({ accepted: true }));
		const project = click();
		await project.store();

		expect(await project.reportClaim()).toBe('retrying');
		expect(await project.alarmTime()).toBeGreaterThan(Date.now());

		await project.alarm();

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(sentBody(fetchMock, 1)).toEqual(sentBody(fetchMock, 0));
	});

	it('gives up after the last retry', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('down', { status: 503 }));
		const project = click();
		await project.store();

		expect(await project.reportClaim()).toBe('retrying');
		for (let retry = 0; retry < 4; retry++) {
			await project.alarm();
		}

		expect(fetchMock).toHaveBeenCalledTimes(5);
		await project.alarm();
		expect(fetchMock).toHaveBeenCalledTimes(5);
		expect(await project.stored()).toEqual({});
	});

	it.each([
		[400, 'invalid_click_id'],
		[404, 'unknown_click'],
		[409, 'duplicate_event_id'],
		[422, 'outside_attribution_window'],
	])('does not retry a report Freebuff refuses with %i %s', async (status, error) => {
		const fetchMock = freebuffAnswers(Response.json({ error }, { status }));
		const project = click();
		await project.store();

		expect(await project.reportClaim()).toBe('failed');
		await project.alarm();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('sends nothing without an API key and deletes the click id at expiry', async () => {
		const fetchMock = freebuffAnswers();
		const project = click({ apiKey: null });
		await project.store();

		expect(await project.reportClaim()).toBe('no-api-key');
		expect(fetchMock).not.toHaveBeenCalled();

		await project.alarm();
		expect(await project.stored()).toEqual({});
	});

	it('never logs the click id or the API key', async () => {
		const logs = (['log', 'info', 'warn', 'error'] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation(() => {}),
		);
		freebuffAnswers(new Response(`rejected ${CLICK_ID}`, { status: 400 }), new Error(`failed for ${CLICK_ID}`));
		const first = click();
		await first.store();
		await first.reportClaim();
		const second = click();
		await second.store();
		await second.reportClaim();

		const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
		expect(logs.flatMap((log) => log.mock.calls)).toHaveLength(2);
		expect(logged).not.toContain(CLICK_ID);
		expect(logged).not.toContain('fbadv_test_key');
	});
});

describe('POST /create with a Freebuff click id', () => {
	const mockEnv = {
		...env,
		INTEGRATION_TOKEN: 'test-token',
		CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
		PROGRAMMATIC_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
		CREATE_DB_DATASET: { writeDataPoint: vi.fn().mockResolvedValue(undefined) },
		DELETE_DB_WORKFLOW: { create: vi.fn().mockResolvedValue(undefined) },
		DELETE_STALE_WORKFLOW: { create: vi.fn().mockResolvedValue(undefined) },
	};

	async function create(projectId: string, body: Record<string, unknown>) {
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(JSON.stringify({ data: { id: projectId } }), { status: 201 }));
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request('https://worker.example.com/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1', name: 'my-db', ...body }),
				headers: { 'Content-Type': 'application/json' },
			}),
			mockEnv as any,
			ctx,
		);
		const stub = namespace.get(namespace.idFromName(projectId));
		// Read before the background tasks finish: the click id is stored before the response.
		const stored = await runInDurableObject(stub, async (_, state) => Object.fromEntries(await state.storage.list()));
		await waitOnExecutionContext(ctx);
		return {
			response,
			fetchMock,
			stored,
			alarmTime: await runInDurableObject(stub, (_, state) => state.storage.getAlarm()),
			runAlarm: () => runDurableObjectAlarm(stub),
		};
	}

	it('keeps the click id for the project until the database expires', async () => {
		const before = Date.now();
		const { response, stored, alarmTime, runAlarm } = await create('proj_with_click', {
			freebuffClickId: CLICK_ID,
			ttlMs: 60 * 60_000,
		});

		expect(response.status).toBe(201);
		expect(stored).toMatchObject({ clickId: CLICK_ID });
		expect(alarmTime).toBeGreaterThanOrEqual(before + 60 * 60_000);
		expect(alarmTime).toBeLessThan(before + 61 * 60_000);
		expect(await runAlarm()).toBe(true);
	});

	it('sends the click id to no one and returns it to no one', async () => {
		const { response, fetchMock } = await create('proj_private_click', { freebuffClickId: CLICK_ID });

		expect(await response.text()).not.toContain(CLICK_ID);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(CLICK_ID);
	});

	it('creates the database when the click id cannot be stored', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: { id: 'proj_x' } }), { status: 201 }));
		const ctx = createExecutionContext();
		const failing = { store: async () => {}, linkProject: () => Promise.reject(new Error(`failed for ${CLICK_ID}`)) };
		const response = await worker.fetch(
			new Request('https://worker.example.com/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1', name: 'my-db', freebuffClickId: CLICK_ID }),
			}),
			{ ...mockEnv, FREEBUFF_CLICK: { idFromName: (name: string) => name, get: () => failing } } as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(201);
		expect(JSON.stringify(error.mock.calls)).not.toContain(CLICK_ID);
	});

	it('links the click to its last database until that database expires', async () => {
		const clickId = `bfc_${crypto.randomUUID()}`;
		const createDbWorker = new CreateDbWorker(createExecutionContext(), env as any);
		const linkStub = namespace.get(namespace.idFromName(clickObjectName(clickId)));

		await create('proj_first_run', { freebuffClickId: clickId });
		expect(await createDbWorker.findFreebuffProject(clickId)).toBe('proj_first_run');

		const before = Date.now();
		await create('proj_second_run', { freebuffClickId: clickId, ttlMs: 60 * 60_000 });
		expect(await createDbWorker.findFreebuffProject(clickId)).toBe('proj_second_run');
		expect(await runInDurableObject(linkStub, async (_, state) => Object.fromEntries(await state.storage.list()))).toEqual({
			projectID: 'proj_second_run',
		});
		const alarmTime = await runInDurableObject(linkStub, (_, state) => state.storage.getAlarm());
		expect(alarmTime).toBeGreaterThanOrEqual(before + 60 * 60_000);

		expect(await runDurableObjectAlarm(linkStub)).toBe(true);
		expect(await createDbWorker.findFreebuffProject(clickId)).toBeNull();
	});

	it('creates the database and stores nothing without a click id', async () => {
		const { response, stored } = await create('proj_without_click', {});

		expect(response.status).toBe(201);
		expect(stored).toEqual({});
	});

	it('creates the database and stores nothing for a malformed click id', async () => {
		const { response, stored } = await create('proj_bad_click', { freebuffClickId: 'tampered' });

		expect(response.status).toBe(201);
		expect(stored).toEqual({});
	});
});

describe('a database from an ad that somebody asks to keep', () => {
	const DAY_MS = 24 * 60 * 60_000;
	const linkOf = (clickId: string) => namespace.get(namespace.idFromName(clickObjectName(clickId)));
	const alarmOf = (stub: DurableObjectStub<FreebuffClick>) => runInDurableObject(stub, (_, state) => state.storage.getAlarm());

	/** What a create with this click id leaves, for a database that lives three days. */
	async function storedClick() {
		const [projectID, clickId] = [`proj_${crypto.randomUUID()}`, `bfc_${crypto.randomUUID()}`];
		const createdAt = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(createdAt);
		const stub = namespace.get(namespace.idFromName(projectID));
		await stub.store(clickId, createdAt + 3 * DAY_MS);
		await linkOf(clickId).linkProject(projectID, createdAt + 3 * DAY_MS);
		return { projectID, clickId, createdAt, stub };
	}

	it('keeps its click id and the link to it until the new deletion time', async () => {
		const { projectID, clickId, createdAt, stub } = await storedClick();
		await stub.extend(projectID, createdAt + 10 * DAY_MS);

		expect(await alarmOf(stub)).toBe(createdAt + 10 * DAY_MS);
		expect(await alarmOf(linkOf(clickId))).toBe(createdAt + 10 * DAY_MS);
		vi.spyOn(Date, 'now').mockReturnValue(createdAt + 10 * DAY_MS);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await runInDurableObject(stub, async (_, state) => (await state.storage.list()).size)).toBe(0);
	});

	it('keeps them no longer than Freebuff counts a click', async () => {
		const { projectID, clickId, createdAt, stub } = await storedClick();
		vi.spyOn(Date, 'now').mockReturnValue(createdAt + 2 * DAY_MS);
		await stub.extend(projectID, createdAt + 32 * DAY_MS);

		expect(await alarmOf(stub)).toBe(createdAt + ATTRIBUTION_WINDOW_MS);
		expect(await alarmOf(linkOf(clickId))).toBe(createdAt + ATTRIBUTION_WINDOW_MS);
	});

	it('leaves the link alone when a later database of the same click has taken it', async () => {
		const { projectID, clickId, createdAt, stub } = await storedClick();
		await linkOf(clickId).linkProject('proj_later', createdAt + 4 * DAY_MS);
		await stub.extend(projectID, createdAt + 10 * DAY_MS);

		expect(await alarmOf(stub)).toBe(createdAt + 10 * DAY_MS);
		expect(await linkOf(clickId).findProject()).toBe('proj_later');
		expect(await alarmOf(linkOf(clickId))).toBe(createdAt + 4 * DAY_MS);
	});

	it('does not wait longer for the retry of a report', async () => {
		freebuffAnswers(new Response('down', { status: 503 }));
		const { projectID, createdAt, stub } = await storedClick();
		await runInDurableObject(stub, async (instance: FreebuffClick) => {
			(instance as unknown as { env: Record<string, unknown> }).env = {
				FREEBUFF_CLICK: namespace,
				FREEBUFF_CONVERSION_API_KEY: 'fbadv_test_key',
			};
			expect(await instance.reportClaim(projectID)).toBe('retrying');
		});
		const retryAt = await alarmOf(stub);
		await stub.extend(projectID, createdAt + 10 * DAY_MS);
		expect(retryAt).toBeLessThan(createdAt + DAY_MS);
		expect(await alarmOf(stub)).toBe(retryAt);
	});

	it('stores nothing when it did not come from an ad', async () => {
		const stub = namespace.get(namespace.idFromName(`proj_${crypto.randomUUID()}`));
		await stub.extend('proj_1', Date.now() + 10 * DAY_MS);
		expect(await runInDurableObject(stub, async (_, state) => (await state.storage.list()).size)).toBe(0);
		expect(await alarmOf(stub)).toBeNull();
	});
});

describe('findFreebuffProject', () => {
	it('finds nothing for an unknown or malformed click id, or for a project id', async () => {
		const createDbWorker = new CreateDbWorker(createExecutionContext(), env as any);
		const projectID = `proj_${crypto.randomUUID()}`;
		await namespace.get(namespace.idFromName(projectID)).store(CLICK_ID, Date.now() + 60 * 60_000);

		expect(await createDbWorker.findFreebuffProject(`bfc_${crypto.randomUUID()}`)).toBeNull();
		expect(await createDbWorker.findFreebuffProject('not-a-click-id')).toBeNull();
		expect(await createDbWorker.findFreebuffProject(projectID)).toBeNull();
	});

	it('still finds the project after its claim was reported', async () => {
		const clickId = `bfc_${crypto.randomUUID()}`;
		const link = namespace.get(namespace.idFromName(clickObjectName(clickId)));
		await link.linkProject('proj_claimed', Date.now() + 60 * 60_000);
		freebuffAnswers(Response.json({ accepted: true }));
		const project = click();
		await project.store();
		await project.reportClaim('proj_claimed');

		expect(await link.findProject()).toBe('proj_claimed');
	});
});

describe('a workspace that claimed a Freebuff database', () => {
	const createDbWorker = () => new CreateDbWorker(createExecutionContext(), env as any);
	const lookup = async (workspaceId: string) => {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request(`https://worker.example.com/freebuff/workspaces/${workspaceId}`),
			{ ...env, CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) } } as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		return response;
	};
	const uniqueId = () => crypto.randomUUID().replaceAll('-', '');

	it('is found by Console, without the project or the click id', async () => {
		const [projectID, workspaceId] = [`proj_${uniqueId()}`, uniqueId()];
		await namespace.get(namespace.idFromName(projectID)).store(CLICK_ID, Date.now() + 60 * 60_000);

		expect(await (await lookup(workspaceId)).json()).toEqual({ freebuff: false });
		// Not yet: Freebuff has not accepted the claim.
		await createDbWorker().linkFreebuffWorkspace(projectID, workspaceId);
		expect(await (await lookup(workspaceId)).json()).toEqual({ freebuff: false });

		await namespace.get(namespace.idFromName(workspaceObjectName(workspaceId))).linkProject(projectID);
		expect(await (await lookup(workspaceId)).json()).toEqual({ freebuff: true });
		// The test worker has no API key, so the report stops once the click id is found.
		expect(await createDbWorker().reportFreebuffSubscription(workspaceId, '2026-12-20T10:00:00.000Z')).toBe('no-api-key');
	});

	it('is not linked when the project did not come from Freebuff', async () => {
		const workspaceId = uniqueId();

		await createDbWorker().linkFreebuffWorkspace(`proj_${uniqueId()}`, workspaceId);
		expect(await (await lookup(workspaceId)).json()).toEqual({ freebuff: false });
		expect(await createDbWorker().reportFreebuffSubscription(workspaceId, '2026-12-20T10:00:00.000Z')).toBe('no-click');
	});

	it('is not looked up for something that is not a workspace id', async () => {
		expect((await lookup('click:bfc_1')).status).toBe(405);
	});
});

describe('reportFreebuffClaim', () => {
	it('finds the click id of the claimed project and of no other', async () => {
		const fetchMock = freebuffAnswers();
		const projectID = `proj_${crypto.randomUUID()}`;
		await namespace.get(namespace.idFromName(projectID)).store(CLICK_ID, Date.now() + 60 * 60_000);
		const createDbWorker = new CreateDbWorker(createExecutionContext(), env as any);

		expect(await createDbWorker.reportFreebuffClaim(`proj_${crypto.randomUUID()}`)).toBe('no-click');
		// The test worker has no API key, so the report stops once the click id is found.
		expect(await createDbWorker.reportFreebuffClaim(projectID)).toBe('no-api-key');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('is not reachable over HTTP', async () => {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request('https://worker.example.com/reportFreebuffClaim', {
				method: 'POST',
				body: JSON.stringify(['proj_1']),
			}),
			{ ...env, CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) } } as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(405);
	});
});
