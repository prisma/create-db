import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	abortAllDurableObjects,
	createExecutionContext,
	env,
	runDurableObjectAlarm,
	runInDurableObject,
	waitOnExecutionContext,
} from 'cloudflare:test';
import { handler as worker } from '../src/index';
import { clickObjectName } from '../src/freebuff-click';
import {
	CREATE_WAIT_MS,
	IdempotentCreate,
	MAX_NEW_CREDENTIALS,
	idempotencyObjectName,
	parseIdempotencyKey,
} from '../src/idempotent-create';
import { agentOffer } from '../src/keep/offer';
import { hashProof, proofHashes } from '../src/keep-proof';
import { type ProjectExpiry, projectRecord, toDeletionDate } from '../src/project-expiry';
import { proofOf } from './keep-helpers';

const HOUR_MS = 60 * 60 * 1000;
const PROJECTS = 'https://api.prisma.io/v1/projects';
const POSTHOG = 'https://posthog.example.com/capture';

const bindings = env as unknown as {
	IDEMPOTENT_CREATE: DurableObjectNamespace<IdempotentCreate>;
	PROJECT_EXPIRY: DurableObjectNamespace;
	FREEBUFF_CLICK: DurableObjectNamespace;
};
const creates = bindings.IDEMPOTENT_CREATE;
const expiries = bindings.PROJECT_EXPIRY as DurableObjectNamespace<ProjectExpiry>;

type Call = { url: string; body: any; headers: Record<string, string> };
type Body = { data: any; deletionDate: string; agentOffer?: string; reused?: boolean; error?: string };

/** What the Management API was asked, and how it answers. */
let calls: Call[] = [];
let answerCreate: () => Promise<Response> | Response;
let answerConnection: () => Promise<Response> | Response;
let logs: unknown[][] = [];
let created = 0;
let connections = 0;

/** A connection as `POST /v1/databases/{id}/connections` returns it: without a `directConnection`. */
const connection = (secret: string, name: string) => ({
	id: `con_${secret}`,
	type: 'connection',
	name,
	kind: 'postgres',
	endpoints: {
		direct: { host: 'db.example.com', port: 5432, connectionString: `postgres://user:${secret}@db.example.com:5432/postgres` },
		pooled: { host: 'pooled.example.com', port: 5432, connectionString: `postgres://user:${secret}@pooled.example.com:5432/postgres` },
	},
	connectionString: `prisma+postgres://accelerate.example.com/?api_key=${secret}`,
	host: 'db.example.com',
	user: 'user',
	pass: secret,
	database: { id: 'db_1', name: 'first-name' },
});

function newProject(): Response {
	const id = `proj_${++created}_${crypto.randomUUID()}`;
	const first = connection(`secret-first-${created}`, 'first-name');
	return Response.json(
		{
			data: {
				id,
				type: 'project',
				name: 'first-name',
				database: {
					id: `db_${created}`,
					name: 'first-name',
					region: { id: 'us-east-1', name: 'us-east-1' },
					connections: [first],
					connectionString: first.connectionString,
					directConnection: { host: first.host, user: first.user, pass: first.pass },
				},
			},
		},
		{ status: 201 },
	);
}

const newConnection = () => Response.json({ data: connection(`secret-repeat-${++connections}`, 'create-db retry') });
const apiError = (status: number) => new Response('{"error":{"code":"internal","message":"upstream detail"}}', { status });

const loseAnswer = (): never => {
	throw new TypeError('Network connection lost.');
};

const programmaticLimit = vi.fn();
const generalLimit = vi.fn();
const createWorkflow = vi.fn();
const writeDataPoint = vi.fn();
const testEnv = {
	...env,
	INTEGRATION_TOKEN: 'test-token',
	CREATE_DB_RATE_LIMITER: { limit: generalLimit },
	PROGRAMMATIC_RATE_LIMITER: { limit: programmaticLimit },
	CREATE_DB_DATASET: { writeDataPoint },
	DELETE_DB_WORKFLOW: { create: createWorkflow },
	DELETE_STALE_WORKFLOW: { create: vi.fn() },
	POSTHOG_API_KEY: 'posthog-key',
	POSTHOG_API_HOST: 'https://posthog.example.com',
};

const stubFor = async (key: string) => creates.get(creates.idFromName(await idempotencyObjectName(key.toLowerCase())));

/** Gives the object of this key the mocked bindings. Needed again after a restart. */
async function prepare(key: string, overrides: Record<string, unknown> = {}) {
	const stub = await stubFor(key);
	await runInDurableObject(stub, (instance) => {
		(instance as unknown as { env: unknown }).env = { ...testEnv, ...overrides };
	});
	return stub;
}

const stored = async (key: string): Promise<Record<string, any>> =>
	runInDurableObject(await stubFor(key), async (_, state) => Object.fromEntries(await state.storage.list()));

function request(key: string | undefined, body: Record<string, unknown> = {}) {
	return new Request('https://worker.example.com/create', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'cf-connecting-ip': '203.0.113.7',
			...(key === undefined ? {} : { 'Idempotency-Key': key }),
		},
		body: JSON.stringify({ region: 'us-east-1', name: 'first-name', ...body }),
	});
}

/** One `POST /create`, with the background work done. */
async function send(key: string | undefined, body: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
	if (key !== undefined && parseIdempotencyKey(key)) {
		await prepare(key, overrides);
	}
	const ctx = createExecutionContext();
	const res = await worker.fetch(request(key, body), { ...testEnv, ...overrides } as any, ctx);
	const text = await res.text();
	const answeredAt = performance.now();
	await waitOnExecutionContext(ctx);
	return { res, status: res.status, text, answeredAt, json: () => JSON.parse(text) as Body };
}

const projectCalls = () => calls.filter((call) => call.url === PROJECTS);
const connectionCalls = () => calls.filter((call) => call.url.endsWith('/connections'));
const events = () => calls.filter((call) => call.url === POSTHOG);
const directString = (body: Body) => body.data.database.connections[0].endpoints.direct.connectionString as string;

function hold() {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { held, release: () => release() };
}

/** Moves the clock without touching the object's alarm. */
function setClock(time: number) {
	vi.spyOn(Date, 'now').mockReturnValue(time);
}

beforeEach(() => {
	calls = [];
	logs = [];
	created = 0;
	connections = 0;
	answerCreate = newProject;
	answerConnection = newConnection;
	for (const mock of [programmaticLimit, generalLimit]) {
		mock.mockReset().mockResolvedValue({ success: true });
	}
	createWorkflow.mockReset().mockResolvedValue(undefined);
	writeDataPoint.mockReset();
	for (const method of ['log', 'warn', 'error'] as const) {
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
			logs.push(args);
		});
	}
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = String(input);
		calls.push({ url, body: JSON.parse(init?.body as string), headers: init?.headers as Record<string, string> });
		if (url === PROJECTS) {
			return answerCreate();
		}
		if (/^https:\/\/api\.prisma\.io\/v1\/databases\/[^/]+\/connections$/.test(url)) {
			return answerConnection();
		}
		if (url === POSTHOG) {
			return new Response(null, { status: 200 });
		}
		throw new Error(`Unexpected request to ${url}`);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('parseIdempotencyKey', () => {
	it('accepts random version 4 UUIDs, in either case', () => {
		for (let i = 0; i < 500; i++) {
			const key = crypto.randomUUID();
			expect(parseIdempotencyKey(key)).toBe(key);
			expect(parseIdempotencyKey(key.toUpperCase())).toBe(key);
		}
	});

	it.each([
		['empty', ''],
		['not a UUID', 'my-project-my-task'],
		['version 1', 'd9428888-122b-11e1-b85c-61cd3cbb3210'],
		['version 7', '019535d9-3df7-79fb-b466-fa907fa17f9e'],
		['another variant', '6f1f7f3c-2f0e-4b6d-c1a2-5d0f3b8e9a71'],
		['without dashes', '6f1f7f3c2f0e4b6d91a25d0f3b8e9a71'],
		['with text around it', 'x6f1f7f3c-2f0e-4b6d-91a2-5d0f3b8e9a71'],
		['two values', '6f1f7f3c-2f0e-4b6d-91a2-5d0f3b8e9a71, 6f1f7f3c-2f0e-4b6d-91a2-5d0f3b8e9a71'],
		['nil', '00000000-0000-0000-0000-000000000000'],
		['nil with version 4 bits', '00000000-0000-4000-8000-000000000000'],
		['repeated digits', '11111111-2222-4333-8444-555555555555'],
		['a documentation example', '550e8400-e29b-41d4-a716-446655440000'],
		['the same example in upper case', '550E8400-E29B-41D4-A716-446655440000'],
		['an example with other last digits', '550e8400-e29b-41d4-a716-446655440001'],
		['the example for crypto.randomUUID()', '36b8f84d-df4e-4d49-b662-bcde71a8764f'],
		['another common example', 'de305d54-75b4-431b-adb2-eb6b9e546014'],
		['a made-up sequence', 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'],
	])('refuses a key that is %s', (_, key) => {
		expect(parseIdempotencyKey(key)).toBeUndefined();
	});
});

describe('POST /create with an Idempotency-Key', () => {
	it('returns the same database with a new connection string on a repeat', async () => {
		const key = crypto.randomUUID();
		const first = await send(key);
		const second = await send(key, { name: 'second-name' });
		const [a, b] = [first.json(), second.json()];

		expect(first.status).toBe(201);
		expect(a).not.toHaveProperty('reused');
		expect(second.status).toBe(200);
		expect(b.reused).toBe(true);
		expect(b.data.id).toBe(a.data.id);
		expect(b.data.name).toBe('first-name');
		expect(b.data.database).toMatchObject({ id: a.data.database.id, name: 'first-name', region: { id: 'us-east-1' } });
		expect(b.deletionDate).toBe(a.deletionDate);
		expect(directString(b)).not.toBe(directString(a));

		expect(projectCalls()).toHaveLength(1);
		expect(connectionCalls()).toHaveLength(1);
		expect(connectionCalls()[0]).toMatchObject({
			url: 'https://api.prisma.io/v1/databases/db_1/connections',
			body: { name: 'create-db retry' },
			headers: { Authorization: 'Bearer test-token' },
		});
	});

	it('keeps the proofs of both connection strings', async () => {
		const key = crypto.randomUUID();
		const { data } = (await send(key)).json();
		await send(key);

		const hashes = await proofHashes(data.id, [connection('secret-first-1', ''), connection('secret-repeat-1', '')]);
		expect(hashes).toHaveLength(2);
		const expiry = bindings.PROJECT_EXPIRY.get(bindings.PROJECT_EXPIRY.idFromName(data.id));
		expect(await runInDurableObject(expiry, (_, state) => state.storage.get('proofHashes'))).toEqual(hashes);
	});

	it.each([
		['fails', () => Promise.reject(new Error('unavailable'))],
		['takes too long', () => new Promise((resolve) => setTimeout(resolve, 1500))],
	])('answers a repeat when storing the proof %s', async (_, addProofHash) => {
		const key = crypto.randomUUID();
		await send(key);
		const addProof = vi.fn(addProofHash);
		const startedAt = performance.now();
		const { status, answeredAt } = await send(key, {}, { PROJECT_EXPIRY: { idFromName: String, get: () => ({ addProofHash: addProof }) } });

		expect(status).toBe(200);
		expect(answeredAt - startedAt).toBeLessThan(1400);
		expect(addProof).toHaveBeenCalledTimes(1);
	});

	it('takes the proof of the first and of the new connection string, as the command makes them', async () => {
		const key = crypto.randomUUID();
		for (const { data } of [(await send(key)).json(), (await send(key)).json()]) {
			const proof = await proofOf(data.database.connections[0].endpoints.direct.connectionString, data.id);
			expect(await projectRecord(expiries, data.id).checkProof([await hashProof(proof)])).toBe('ok');
		}
	});

	it('shows the deletion time the database has now, also when the first one has moved', async () => {
		const key = crypto.randomUUID();
		const first = (await send(key)).json();
		const { requestId, deleteAt } = (await projectRecord(expiries, first.data.id).keep({ noEvents: false }))!;

		const repeat = (await send(key)).json();
		expect(repeat.deletionDate).toBe(toDeletionDate(deleteAt));
		expect(Date.parse(repeat.deletionDate)).toBeGreaterThan(Date.parse(first.deletionDate) + 26 * 24 * HOUR_MS);

		await projectRecord(expiries, first.data.id).settleKeep(requestId, { answeredAt: Date.now(), refused: true });
		expect((await send(key)).json().deletionDate).toBe(first.deletionDate);
	});

	it.each([
		['fails', () => Promise.reject(new Error('unavailable'))],
		['takes too long', () => new Promise<never>(() => {})],
		['has no time', async () => null],
	])('shows the first deletion time when reading the one from now %s', async (_, read) => {
		const key = crypto.randomUUID();
		const first = (await send(key)).json();
		const record = { addProofHash: async () => true, read };
		const startedAt = performance.now();
		const repeat = await send(key, {}, { PROJECT_EXPIRY: { idFromName: String, get: () => record } });

		expect(repeat.status).toBe(200);
		expect(repeat.json().deletionDate).toBe(first.deletionDate);
		expect(repeat.answeredAt - startedAt).toBeLessThan(2000);
	});

	describe('from the command, while keeping by email is switched on', () => {
		const cli = { source: 'cli' };

		it('makes the same offer on a repeat', async () => {
			for (const AGENT_SIGNUP of ['on', 'test', 'test', 'test', 'test']) {
				const key = crypto.randomUUID();
				const first = (await send(key, cli, { AGENT_SIGNUP })).json();
				const repeat = (await send(key, cli, { AGENT_SIGNUP })).json();
				expect(first.agentOffer).toBe(agentOffer({ AGENT_SIGNUP }, first.data.id));
				expect(repeat).toMatchObject({ reused: true, agentOffer: first.agentOffer });
			}
		});

		it('makes no offer on a repeat that has none to make', async () => {
			const key = crypto.randomUUID();
			await send(key, cli, { AGENT_SIGNUP: 'on' });
			expect((await send(key, cli, { AGENT_SIGNUP: 'quiet' })).text).not.toContain('agentOffer');
			expect((await send(key, {}, { AGENT_SIGNUP: 'on' })).text).not.toContain('agentOffer');

			// Without its proof, the new connection string could not keep the database.
			const record = { addProofHash: async () => false, read: async () => null };
			const unproven = await send(key, cli, { AGENT_SIGNUP: 'on', PROJECT_EXPIRY: { idFromName: String, get: () => record } });
			expect(unproven.status).toBe(200);
			expect(unproven.text).not.toContain('agentOffer');
		});

		it('makes no offer to another caller that waits for the same create', async () => {
			const key = crypto.randomUUID();
			const { held, release } = hold();
			answerCreate = () => held.then(newProject);
			await prepare(key, { AGENT_SIGNUP: 'on' });
			const ctx = createExecutionContext();
			const call = async (body: Record<string, unknown>) => {
				const response = await worker.fetch(request(key, body), testEnv as any, ctx);
				return response.json<Body>();
			};

			const creating = call(cli);
			await vi.waitFor(() => expect(projectCalls()).toHaveLength(1));
			const objects = vi.spyOn(creates, 'get');
			const waiting = [cli, { source: 'programmatic' }, {}].map(call);
			await vi.waitFor(() => expect(objects).toHaveBeenCalledTimes(3));
			release();
			const first = await creating;
			const [repeat, ...others] = await Promise.all(waiting);
			await waitOnExecutionContext(ctx);

			expect(first.agentOffer).toBe('email');
			expect(repeat).toEqual({ ...first, reused: true });
			const { agentOffer: offer, ...withoutOffer } = first;
			expect(others).toEqual([1, 2].map(() => ({ ...withoutOffer, reused: true })));
			expect(projectCalls()).toHaveLength(1);
		});

		it('makes the offer for a key from before it was switched on', async () => {
			const key = crypto.randomUUID();
			await send(key);
			expect((await send(key, cli, { AGENT_SIGNUP: 'on' })).json().agentOffer).toBe('email');
			expect((await stored(key)).record).not.toHaveProperty('source');
		});
	});

	it('answers a repeat with every field the CLI and the claim worker read', async () => {
		const key = crypto.randomUUID();
		await send(key);
		const { data } = (await send(key)).json();
		const issued = connection('secret-repeat-1', 'create-db retry');

		expect(data.database.connections).toEqual([issued]);
		expect(data.database.connections[0].endpoints.pooled.connectionString).toBe(issued.endpoints.pooled.connectionString);
		expect(data.database.connectionString).toBe(issued.connectionString);
		expect(data.database.directConnection).toEqual({ host: 'db.example.com', user: 'user', pass: 'secret-repeat-1' });
		expect(data.database.region).toEqual({ id: 'us-east-1', name: 'us-east-1' });
	});

	it('answers the first call exactly as a call without a key', async () => {
		const answer = await newProject().text();
		answerCreate = () => new Response(answer, { status: 201 });
		setClock(Date.now());

		const keyed = await send(crypto.randomUUID());
		const plain = await send(undefined);

		expect(keyed.text).toBe(plain.text);
		expect(keyed.status).toBe(plain.status);
		expect([...keyed.res.headers]).toEqual([...plain.res.headers]);
	});

	it('makes a database per key, and one per call without a key', async () => {
		const ids = [];
		for (const key of [crypto.randomUUID(), crypto.randomUUID(), undefined, undefined]) {
			ids.push((await send(key)).json().data.id);
		}
		expect(new Set(ids).size).toBe(4);
		expect(projectCalls()).toHaveLength(4);
		expect(connectionCalls()).toHaveLength(0);
	});

	it('treats the key in upper case as the same key', async () => {
		const key = crypto.randomUUID();
		const first = await send(key);
		const second = await send(key.toUpperCase());
		expect(second.json().data.id).toBe(first.json().data.id);
	});

	it('shares one create between calls at the same moment, and finishes it once', async () => {
		const key = crypto.randomUUID();
		const clickId = `bfc_1.${crypto.randomUUID()}`;
		const body = { freebuffClickId: clickId, source: 'programmatic', analytics: { eventName: 'web:created', properties: { a: 1 } } };
		const { held, release } = hold();
		answerCreate = () => held.then(newProject);
		await prepare(key);
		const store = vi.spyOn(bindings.FREEBUFF_CLICK, 'get');

		const ctx = createExecutionContext();
		const answers = [1, 2, 3].map(() => worker.fetch(request(key, body), testEnv as any, ctx));
		await vi.waitFor(() => expect(projectCalls()).toHaveLength(1));
		release();
		const responses = await Promise.all(answers);
		const bodies = await Promise.all(responses.map((res) => res.json<Body>()));
		await waitOnExecutionContext(ctx);
		await send(key, body);

		expect(new Set(bodies.map(({ data }) => data.id)).size).toBe(1);
		expect(new Set(bodies.map(directString)).size).toBe(1);
		expect(bodies.filter(({ reused }) => reused)).toHaveLength(2);
		expect(responses.map(({ status }) => status).sort()).toEqual([200, 200, 201]);
		expect(projectCalls()).toHaveLength(1);
		expect(programmaticLimit).toHaveBeenCalledTimes(1);
		expect(createWorkflow).toHaveBeenCalledTimes(1);
		expect(createWorkflow.mock.calls[0]![0].params).toMatchObject({ projectID: bodies[0]!.data.id });
		expect(writeDataPoint).toHaveBeenCalledTimes(1);
		expect(events()).toHaveLength(1);
		expect(events()[0]!.body).toMatchObject({ event: 'web:created', properties: { a: 1, 'upstream-status-code': 201 } });
		// One object for the project and one for the click.
		expect(store).toHaveBeenCalledTimes(2);
		const click = bindings.FREEBUFF_CLICK.get(bindings.FREEBUFF_CLICK.idFromName(clickObjectName(clickId)));
		expect(await runInDurableObject(click, (_, state) => state.storage.get('projectID'))).toBe(bodies[0]!.data.id);
		const expiry = bindings.PROJECT_EXPIRY.get(bindings.PROJECT_EXPIRY.idFromName(bodies[0]!.data.id));
		expect(await runInDurableObject(expiry, (_, state) => state.storage.get('deleteAt'))).toBe(Date.parse(bodies[0]!.deletionDate));
	});

	it('finishes the create when the client disconnects before the answer', async () => {
		const key = crypto.randomUUID();
		const { held, release } = hold();
		answerCreate = () => held.then(newProject);
		const stub = await prepare(key);
		const kept: Promise<unknown>[] = [];
		await runInDurableObject(stub, (_, state) => {
			vi.spyOn(state, 'waitUntil').mockImplementation((promise) => void kept.push(promise));
		});

		const ctx = createExecutionContext();
		const waitUntil = vi.spyOn(ctx, 'waitUntil');
		void worker.fetch(request(key), testEnv as any, ctx);
		await vi.waitFor(() => expect(projectCalls()).toHaveLength(1));

		// Both the worker and the object keep the create alive, before it is done.
		expect(waitUntil).toHaveBeenCalledTimes(1);
		expect(kept).toHaveLength(1);
		release();
		await kept[0];
		await Promise.all(kept);

		expect(createWorkflow).toHaveBeenCalledTimes(1);
		expect(writeDataPoint).toHaveBeenCalledTimes(1);
		await waitOnExecutionContext(ctx);
		expect((await send(key)).json()).toMatchObject({ reused: true, data: { id: createWorkflow.mock.calls[0]![0].params.projectID } });
		expect(projectCalls()).toHaveLength(1);
	});

	it('saves that it is creating before the upstream call', async () => {
		const key = crypto.randomUUID();
		let during: unknown;
		answerCreate = async () => {
			during = await stored(key);
			return newProject();
		};
		await send(key);
		expect(during).toEqual({ record: { state: 'creating', region: 'us-east-1', ttlMs: 72 * HOUR_MS, endsAt: expect.any(Number) } });
	});

	it('refuses a repeat after a restart during a create, then creates after the wait', async () => {
		const key = crypto.randomUUID();
		answerCreate = () => new Promise<Response>(() => {});
		await prepare(key);
		const ctx = createExecutionContext();
		const lost = worker.fetch(request(key), testEnv as any, ctx);
		await vi.waitFor(() => expect(projectCalls()).toHaveLength(1));
		await abortAllDurableObjects();
		expect((await lost).status).toBe(503);

		answerCreate = newProject;
		const repeat = await send(key, { source: 'programmatic' });
		expect(repeat.status).toBe(409);
		expect(repeat.json().error).toBe('create_in_progress');
		const retryAfter = Number(repeat.res.headers.get('Retry-After'));
		expect(retryAfter).toBeGreaterThan(CREATE_WAIT_MS / 1000 - 10);
		expect(retryAfter).toBeLessThanOrEqual(CREATE_WAIT_MS / 1000);
		expect(CREATE_WAIT_MS).toBeGreaterThan(26_000);
		expect(projectCalls()).toHaveLength(1);
		expect(programmaticLimit).not.toHaveBeenCalled();

		setClock(Date.now() + retryAfter * 1000);
		const later = await send(key, { source: 'programmatic' });
		expect(later.status).toBe(201);
		expect(later.json()).not.toHaveProperty('reused');
		expect(projectCalls()).toHaveLength(2);
		expect(programmaticLimit).toHaveBeenCalledTimes(1);
	});

	it.each([400, 409, 422, 429])('passes on an API refusal %i, and the next call creates', async (status) => {
		const key = crypto.randomUUID();
		answerCreate = () => apiError(status);
		const failed = await send(key, { analytics: { eventName: 'web:created' } });

		expect(failed.status).toBe(status);
		expect(failed.res.headers.get('Retry-After')).toBeNull();
		expect(failed.text).toBe(await apiError(status).text());
		expect(await stored(key)).toEqual({});
		expect(await runInDurableObject(await stubFor(key), (_, state) => state.storage.getAlarm())).toBeNull();
		expect(writeDataPoint.mock.calls[0]![0].doubles[1]).toBe(status);
		expect(events()).toHaveLength(1);
		expect(createWorkflow).not.toHaveBeenCalled();

		answerCreate = newProject;
		// The refused create made nothing, so another region is fine now.
		const next = await send(key, { region: 'eu-west-3' });
		expect(next.status).toBe(201);
		expect(createWorkflow).toHaveBeenCalledTimes(1);
	});

	it.each([
		['no answer', loseAnswer, 502],
		['a gateway timeout', () => apiError(504), 504],
		['an internal error', () => apiError(500), 500],
		['an unavailable API', () => apiError(503), 503],
		['a success without a project', () => new Response('{"data":{}}', { status: 201 }), 201],
	])('does not create again at once after %s', async (_, answer, status) => {
		const key = crypto.randomUUID();
		answerCreate = answer;
		const unclear = await send(key);
		expect(unclear.status).toBe(status);
		if (status >= 500) {
			const seconds = Number(unclear.res.headers.get('Retry-After'));
			expect(seconds).toBeGreaterThan(50);
			expect(seconds).toBeLessThanOrEqual(CREATE_WAIT_MS / 1000);
		}

		answerCreate = newProject;
		expect((await send(key)).status).toBe(409);
		expect(projectCalls()).toHaveLength(1);

		setClock(Date.now() + CREATE_WAIT_MS + 1000);
		expect((await send(key)).status).toBe(201);
	});

	it('gives up on an upstream call that does not answer, on a create before the wait is over', async () => {
		const key = crypto.randomUUID();
		const limits: number[] = [];
		vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			limits.push(ms);
			return AbortSignal.abort(new DOMException('timed out', 'TimeoutError'));
		});
		const fetchMock = vi.mocked(globalThis.fetch);
		const answer = fetchMock.getMockImplementation()!;
		fetchMock.mockImplementation(async (input, init) => {
			const res = await answer(input, init);
			init?.signal?.throwIfAborted();
			return res;
		});

		const lost = await send(key);
		expect(lost.status).toBe(502);
		expect(lost.json().error).toBe('upstream_unavailable');
		expect(limits).toHaveLength(1);
		expect(limits[0]).toBeGreaterThan(26_000);
		expect(limits[0]).toBeLessThan(CREATE_WAIT_MS);
		expect((await send(key)).status).toBe(409);

		fetchMock.mockImplementation(answer);
		setClock(Date.now() + CREATE_WAIT_MS + 1000);
		expect((await send(key)).status).toBe(201);
		fetchMock.mockImplementation(async (input, init) => {
			init?.signal?.throwIfAborted();
			return answer(input, init);
		});
		expect((await send(key)).status).toBe(502);
		expect(limits).toHaveLength(3);
	});

	it('answers 410 once the database was claimed or deleted, and makes no new project', async () => {
		const key = crypto.randomUUID();
		await send(key);
		answerConnection = () => apiError(404);

		for (let i = 0; i < MAX_NEW_CREDENTIALS + 2; i++) {
			const gone = await send(key);
			expect(gone.status).toBe(410);
			expect(gone.json().error).toBe('database_gone');
		}
		expect(projectCalls()).toHaveLength(1);
		// Remembered after the first 404: repeats must not use up the API's limit.
		expect(connectionCalls()).toHaveLength(1);
	});

	it('refuses the same key with another region or lifetime', async () => {
		const key = crypto.randomUUID();
		await send(key, { ttlMs: 2 * HOUR_MS });

		for (const body of [{ region: 'eu-west-3', ttlMs: 2 * HOUR_MS }, { ttlMs: 3 * HOUR_MS }, {}]) {
			const mismatch = await send(key, body);
			expect(mismatch.status).toBe(422);
			expect(mismatch.json().error).toBe('idempotency_key_mismatch');
		}
		expect((await send(key, { ttlMs: 2 * HOUR_MS })).status).toBe(200);
		expect(projectCalls()).toHaveLength(1);
		expect(connectionCalls()).toHaveLength(1);
	});

	it('refuses another region while the create is still running', async () => {
		const key = crypto.randomUUID();
		const { held, release } = hold();
		answerCreate = () => held.then(newProject);
		await prepare(key);
		const ctx = createExecutionContext();
		const first = worker.fetch(request(key), testEnv as any, ctx);
		await vi.waitFor(() => expect(projectCalls()).toHaveLength(1));

		expect((await worker.fetch(request(key, { region: 'eu-west-3' }), testEnv as any, ctx)).status).toBe(422);
		release();
		expect((await first).status).toBe(201);
		await waitOnExecutionContext(ctx);
	});

	it('takes the default lifetime and the same lifetime in full as equal', async () => {
		const key = crypto.randomUUID();
		await send(key);
		expect((await send(key, { ttlMs: 72 * HOUR_MS })).status).toBe(200);
	});

	it.each(['', 'not-a-uuid', '550e8400-e29b-41d4-a716-446655440000'])('refuses the key "%s" with a JSON error', async (key) => {
		const refused = await send(key);
		expect(refused.status).toBe(400);
		expect(refused.res.headers.get('Content-Type')).toBe('application/json');
		expect(refused.json().error).toBe('invalid_idempotency_key');
		if (key) {
			expect(refused.text).not.toContain(key);
		}
		expect(calls).toEqual([]);
	});

	it('still refuses an invalid body', async () => {
		for (const body of [{ region: '' }, { name: '' }, { ttlMs: 1000 }]) {
			expect((await send(crypto.randomUUID(), body)).status).toBe(400);
		}
		expect(calls).toEqual([]);
	});

	it(`issues ${MAX_NEW_CREDENTIALS} new credentials at most`, async () => {
		const key = crypto.randomUUID();
		await send(key);
		for (let i = 0; i < MAX_NEW_CREDENTIALS; i++) {
			expect((await send(key)).status).toBe(200);
		}
		const refused = await send(key);
		expect(refused.status).toBe(403);
		expect(refused.json().error).toBe('no_more_credentials');
		expect(connectionCalls()).toHaveLength(MAX_NEW_CREDENTIALS);
		expect(projectCalls()).toHaveLength(1);
	});

	it('counts a credential whose answer was lost, and not one the API refused', async () => {
		const key = crypto.randomUUID();
		await send(key);

		answerConnection = () => apiError(429);
		expect((await send(key)).status).toBe(429);
		expect((await stored(key)).record.credentials).toBe(0);

		answerConnection = () => apiError(500);
		expect((await send(key)).status).toBe(500);
		expect((await stored(key)).record.credentials).toBe(1);
		answerConnection = loseAnswer;
		expect((await send(key)).status).toBe(502);
		answerConnection = () => new Response('{}');
		expect((await send(key)).status).toBe(502);
		expect((await stored(key)).record.credentials).toBe(3);
		expect(projectCalls()).toHaveLength(1);
	});

	it('shares one new credential between repeats at the same moment', async () => {
		const key = crypto.randomUUID();
		await send(key);
		// An instant answer could end the first repeat before the others arrive,
		// and then each of them rightly gets a credential of its own.
		const { held, release } = hold();
		answerConnection = () => held.then(newConnection);
		const answers = [1, 2, 3].map(() => worker.fetch(request(key), testEnv as any, createExecutionContext()));
		await vi.waitFor(() => expect(connectionCalls()).toHaveLength(1));
		await scheduler.wait(50);
		release();
		const bodies = await Promise.all((await Promise.all(answers)).map((res) => res.json<Body>()));
		expect(bodies.every(({ reused }) => reused)).toBe(true);
		expect(connectionCalls()).toHaveLength(1);
	});

	describe('rate limits', () => {
		/** Allows this many calls per limiter key. */
		const allow = (limit: number) => {
			const used = new Map<string, number>();
			return async ({ key }: { key: string }) => {
				used.set(key, (used.get(key) ?? 0) + 1);
				return { success: used.get(key)! <= limit };
			};
		};

		it('counts repeats against the general limit only', async () => {
			const key = crypto.randomUUID();
			programmaticLimit.mockImplementation(allow(1));
			await send(key, { source: 'programmatic' });
			expect((await send(key, { source: 'programmatic' })).status).toBe(200);
			expect(programmaticLimit).toHaveBeenCalledExactlyOnceWith({ key: 'programmatic:203.0.113.7' });
			expect(generalLimit).toHaveBeenCalledTimes(2);

			generalLimit.mockResolvedValue({ success: false });
			expect((await send(key, { source: 'programmatic' })).status).toBe(429);
			expect(connectionCalls()).toHaveLength(1);
		});

		it('limits new keys like calls without a key, from one budget', async () => {
			programmaticLimit.mockImplementation(allow(5));
			const statuses = [];
			for (const key of [undefined, undefined, ...Array.from({ length: 5 }, () => crypto.randomUUID())]) {
				statuses.push((await send(key, { source: 'programmatic' })).status);
			}
			expect(statuses).toEqual([201, 201, 201, 201, 201, 429, 429]);
			expect(projectCalls()).toHaveLength(5);
		});

		it('refuses a new key as a call without a key, and remembers nothing', async () => {
			programmaticLimit.mockResolvedValue({ success: false });
			const key = crypto.randomUUID();
			const keyed = await send(key, { source: 'programmatic' });
			const plain = await send(undefined, { source: 'programmatic' });

			expect(keyed.text).toBe(plain.text);
			expect([...keyed.res.headers]).toEqual([...plain.res.headers]);
			expect(await stored(key)).toEqual({});
			// A refused key stays refused.
			expect((await send(key, { source: 'programmatic' })).status).toBe(429);
			expect(projectCalls()).toHaveLength(0);
		});

		it('counts every create that a failed key starts', async () => {
			programmaticLimit.mockImplementation(allow(2));
			answerCreate = () => apiError(409);
			const key = crypto.randomUUID();
			const statuses = [];
			for (let i = 0; i < 3; i++) {
				statuses.push((await send(key, { source: 'programmatic' })).status);
			}
			expect(statuses).toEqual([409, 409, 429]);
		});

		it('creates nothing when the limit cannot be checked', async () => {
			programmaticLimit.mockRejectedValue(new Error('unavailable'));
			expect((await send(crypto.randomUUID(), { source: 'programmatic' })).status).toBe(503);
			expect(projectCalls()).toHaveLength(0);
		});
	});

	it('can be repeated after the object failed before the create', async () => {
		const key = crypto.randomUUID();
		const stub = await prepare(key);
		await runInDurableObject(stub, (_, state) => {
			vi.spyOn(state.storage, 'setAlarm').mockRejectedValueOnce(new Error('unavailable'));
		});
		expect((await send(key)).status).toBe(503);
		expect(projectCalls()).toHaveLength(0);
		expect(JSON.stringify(logs)).not.toContain(key);

		setClock(Date.now() + CREATE_WAIT_MS + 1000);
		expect((await send(key)).status).toBe(201);
		expect(projectCalls()).toHaveLength(1);
	});

	it('creates nothing when the object cannot be reached, and does not touch calls without a key', async () => {
		const unavailable = {
			IDEMPOTENT_CREATE: { idFromName: (name: string) => name, get: () => ({ create: () => Promise.reject(new Error('unavailable')) }) },
		};
		const refused = await send(crypto.randomUUID(), {}, unavailable);
		expect(refused.status).toBe(503);
		expect(refused.json().error).toBe('idempotency_unavailable');
		expect(refused.res.headers.get('Retry-After')).toBe('2');
		expect(calls).toEqual([]);
		expect((await send(undefined, {}, unavailable)).status).toBe(201);
	});

	it('keeps the record until the deletion time, then deletes it', async () => {
		const key = crypto.randomUUID();
		const first = (await send(key, { ttlMs: 2 * HOUR_MS })).json();
		const deleteAt = Date.parse(first.deletionDate);
		const stub = await stubFor(key);

		expect(await stored(key)).toEqual({
			record: {
				state: 'created',
				region: 'us-east-1',
				ttlMs: 2 * HOUR_MS,
				endsAt: deleteAt,
				projectID: first.data.id,
				projectName: 'first-name',
				databaseID: 'db_1',
				databaseName: 'first-name',
				credentials: 0,
			},
		});
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(deleteAt);

		// An alarm left from the create itself does not delete the record early.
		await runDurableObjectAlarm(stub);
		expect(await stored(key)).toHaveProperty('record');
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(deleteAt);

		setClock(deleteAt);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await stored(key)).toEqual({});
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
	});

	it('deletes the record of a create without a known result as well', async () => {
		const key = crypto.randomUUID();
		answerCreate = loseAnswer;
		await send(key);
		const { endsAt } = (await stored(key)).record;
		setClock(endsAt);
		expect(await runDurableObjectAlarm(await stubFor(key))).toBe(true);
		expect(await stored(key)).toEqual({});
	});

	it('keeps the key and the connection strings out of storage, logs, analytics and upstream calls', async () => {
		const key = crypto.randomUUID();
		const body = { analytics: { eventName: 'web:created', properties: { region: 'us-east-1' } } };
		const answers = [await send(key, body), await send(key, body)];
		const kept: unknown[] = [await stored(key)];
		answerConnection = loseAnswer;
		answers.push(await send(key, body));
		answerConnection = () => apiError(404);
		answers.push(await send(key, body));
		answers.push(await send(key, { region: 'eu-west-3' }));
		const { data } = answers[0]!.json();
		const expiry = bindings.PROJECT_EXPIRY.get(bindings.PROJECT_EXPIRY.idFromName(data.id));
		kept.push(await runInDurableObject(expiry, async (_, state) => Object.fromEntries(await state.storage.list())));
		kept.push(await stored(key), logs, calls, createWorkflow.mock.calls, writeDataPoint.mock.calls, generalLimit.mock.calls);
		const everything = JSON.stringify(kept);

		expect(answers.map(({ status }) => status)).toEqual([201, 200, 502, 410, 422]);
		expect(everything).toContain(data.id);
		expect(everything).toContain('web:created');
		expect(everything).not.toContain('secret-');
		expect(everything).not.toMatch(/postgres:\/\//);
		expect(everything.toLowerCase()).not.toContain(key);
		for (const { text, res } of answers) {
			expect(text + JSON.stringify([...res.headers])).not.toContain(key);
		}
		// The object is named after the hash, not the key.
		const names = vi.spyOn(creates, 'idFromName');
		await send(key, { region: 'eu-west-3' });
		expect(names.mock.calls.flat().every((name) => /^[0-9a-f]{64}$/.test(name))).toBe(true);
	});
});
