import { vi } from 'vitest';
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import CreateDbWorker, { handler as worker } from '../src/index';
import type { FreebuffClick } from '../src/freebuff-click';
import type { IdempotentCreate } from '../src/idempotent-create';
import { hashProof } from '../src/keep-proof';
import { projectRecord, type ProjectExpiry } from '../src/project-expiry';

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export const EMAIL = 'anna@example.com';
export const CODE = '804213';
export const TOKEN = 'token-of-the-link_in-the-email-to-the-user-';

const PLATFORM_URL = 'https://api.prisma.io/__create-db/account-requests';
const PROJECTS_URL = 'https://api.prisma.io/v1/projects';
const CONNECTIONS_URL = /^https:\/\/api\.prisma\.io\/v1\/databases\/[^/]+\/connections$/;
const POSTHOG_URL = 'https://posthog.example.com/capture';
const FREEBUFF_URL = 'https://freebuff.com/api/advertisers/conversions';

/** The objects of the worker under test. */
export const bindings = env as unknown as {
	PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry>;
	FREEBUFF_CLICK: DurableObjectNamespace<FreebuffClick>;
	IDEMPOTENT_CREATE: DurableObjectNamespace<IdempotentCreate>;
};

type Call = { url: string; method: string; body: any; headers: Headers; redirect?: string };
type PlatformAnswer = (body: any) => Response | Promise<Response>;

export const toIso = (time: number) => new Date(time).toISOString().replace('.000Z', 'Z');

/** An error as the platform writes it, with texts that must not go anywhere. */
export const platformError = (
	code: string,
	status: number,
	{ attemptsLeft, retryAfter }: { attemptsLeft?: unknown; retryAfter?: string } = {},
) =>
	Response.json(
		{ error: { code, message: `Nobody may see this about ${EMAIL}`, hint: `Nor this about ${CODE}`, attemptsLeft } },
		{ status, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } },
	);

export const codeSent = () => Response.json({ codeExpiresAt: '2026-12-29T12:15:00.000Z' }, { status: 201 });

export const moved = (projectId: string, changes: Record<string, unknown> = {}) =>
	Response.json({ projectId, workspaceId: 'wksp_1', databaseId: 'db_1', createdUser: true, confirmedVia: 'code', ...changes });

export const openLink = (projectId: string, changes: Record<string, unknown> = {}) =>
	Response.json({
		projectId,
		state: 'open',
		agent: 'claude',
		emailHint: 'a•••@example.com',
		databaseCreatedAt: '2026-12-29T12:00:00.000Z',
		keepUntil: '2027-01-28T12:00:00.000Z',
		...changes,
	});

/** After "This wasn't me". The request has not ended when it has another address by now. */
export const declined = (projectId: string, requestEnded = true) => Response.json({ projectId, requestEnded });

/**
 * Stands in for everything the worker calls, and catches what it logs. The
 * platform says yes to every request and every code, until a test changes that.
 */
export function startServices() {
	const calls: Call[] = [];
	const logs: unknown[][] = [];
	const platform: Record<'request' | 'confirm' | 'read' | 'decline', PlatformAnswer> = {
		request: codeSent,
		confirm: ({ projectId }) => moved(projectId),
		read: () => platformError('link-not-valid', 404),
		decline: () => platformError('link-not-valid', 404),
	};
	/** The unclaimed projects at the platform, with the time each was created. */
	const projects = new Map<string, number>();
	let createProject: () => Response = () => new Response(null, { status: 500 });
	let createConnection = createProject;

	function answer({ url, method, body }: Call): Response | Promise<Response> {
		if (url.startsWith(PLATFORM_URL)) {
			const operation = url.slice(PLATFORM_URL.length + 1) || 'request';
			return platform[operation as keyof typeof platform](body);
		}
		if (url === POSTHOG_URL) {
			return new Response(null, { status: 200 });
		}
		if (url === FREEBUFF_URL) {
			return Response.json({ accepted: true });
		}
		if (url === PROJECTS_URL && method === 'POST') {
			return createProject();
		}
		if (CONNECTIONS_URL.test(url)) {
			return createConnection();
		}
		if (url.startsWith(`${PROJECTS_URL}?`)) {
			const data = [...projects].map(([id, createdAt]) => ({ id, name: id, createdAt: new Date(createdAt).toISOString() }));
			return Response.json({ data, pagination: { hasMore: false, nextCursor: null } });
		}
		if (url.startsWith(`${PROJECTS_URL}/`) && method === 'DELETE') {
			return new Response(null, { status: projects.delete(url.slice(PROJECTS_URL.length + 1)) ? 200 : 404 });
		}
		throw new Error(`Unexpected request to ${url}`);
	}

	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const call = {
			url: String(input),
			method: init?.method ?? 'GET',
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
			headers: new Headers(init?.headers),
			redirect: init?.redirect,
		};
		calls.push(call);
		return await answer(call);
	});
	for (const method of ['debug', 'log', 'info', 'warn', 'error'] as const) {
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args));
	}

	return {
		calls,
		logs,
		platform,
		projects,
		/** What the Management API answers to a create, and to a request for a new connection. */
		onCreate: (create: () => Response, connect = createConnection) => {
			createProject = create;
			createConnection = connect;
		},
		/** What the platform was asked about keeping a database. */
		platformCalls: () =>
			calls
				.filter(({ url }) => url.startsWith(PLATFORM_URL))
				.map(({ url, body }) => [url.slice(PLATFORM_URL.length + 1) || 'request', body]),
		/** The events sent, as `[name, properties]`. */
		events: () =>
			calls
				.filter(({ url }) => url === POSTHOG_URL)
				.map(({ body: { event, properties } }) => {
					const { $process_person_profile, ...own } = properties;
					return [event.replace('create_db:', ''), own] as [string, Record<string, unknown>];
				}),
		errors: () => logs.flat().filter((text) => String(text).startsWith('[keep]')),
	};
}

export type Services = ReturnType<typeof startServices>;

export const limiter = (success = true) => ({ limit: vi.fn(async (_: { key: string }) => ({ success })) });

/** The bindings of the worker, with the switch at `quiet`. */
export function makeEnv(overrides: Record<string, unknown> = {}) {
	return {
		...env,
		...bindings,
		AGENT_SIGNUP: 'quiet' as string | undefined,
		INTEGRATION_TOKEN: 'integration-token',
		KEEP_RATE_LIMITER: limiter(),
		CREATE_DB_RATE_LIMITER: limiter(),
		PROGRAMMATIC_RATE_LIMITER: limiter(),
		CREATE_DB_DATASET: { writeDataPoint: vi.fn() },
		DELETE_DB_WORKFLOW: { create: vi.fn(async (_: { params: { projectID: string; deleteAt: number } }) => {}) },
		POSTHOG_API_KEY: 'posthog-key',
		POSTHOG_API_HOST: 'https://posthog.example.com',
		...overrides,
	};
}

export type TestEnv = ReturnType<typeof makeEnv>;

/** The delete workflows that were started, as `[project, time]`. */
export const workflows = ({ DELETE_DB_WORKFLOW }: TestEnv) =>
	DELETE_DB_WORKFLOW.create.mock.calls.map(([{ params }]) => [params.projectID, params.deleteAt]);

/** One HTTP request. Calls `onAnswer` when the answer is there, and returns once the work in the background is done. */
export async function send(path: string, init: RequestInit, testEnv: TestEnv, onAnswer = () => {}) {
	const ctx = createExecutionContext();
	const headers = new Headers({ 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' });
	new Headers(init.headers).forEach((value, name) => headers.set(name, value));
	const request = new Request(`https://worker.example.com${path}`, { method: 'POST', ...init, headers });
	const startedAt = performance.now();
	const response = await worker.fetch(request, testEnv as any, ctx);
	const text = await response.text();
	const tookMs = performance.now() - startedAt;
	onAnswer();
	await waitOnExecutionContext(ctx);
	return { status: response.status, headers: response.headers, text, tookMs, json: () => JSON.parse(text) };
}

export const post = (path: string, body: unknown, testEnv: TestEnv) => send(path, { body: JSON.stringify(body) }, testEnv);

type Project = { id: string; proof: string };

/** `create-db claim <id> --email`. */
export const requestKeep = ({ id, proof }: Project, testEnv: TestEnv, changes: Record<string, unknown> = {}) =>
	post('/keep/request', { projectId: id, proofs: [proof], email: EMAIL, agent: 'claude', ...changes }, testEnv);

/** `create-db claim <id> --code`. */
export const confirmKeep = ({ id, proof }: Project, testEnv: TestEnv, changes: Record<string, unknown> = {}) =>
	post('/keep/confirm', { projectId: id, proofs: [proof], code: CODE, agent: 'claude', ...changes }, testEnv);

/** A call from the claim worker, which serves the page. */
export async function callFromPage(
	method: 'readKeepLink' | 'confirmKeepLink' | 'declineKeepLink',
	testEnv: TestEnv,
	token: string = TOKEN,
) {
	const ctx = createExecutionContext();
	const answer = await new CreateDbWorker(ctx, testEnv as any)[method](token);
	await waitOnExecutionContext(ctx);
	return answer;
}

const toBase64Url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replaceAll('=', '');

/** The proof as the command makes it from a connection string. */
export async function proofOf(connectionString: string, projectId: string): Promise<string> {
	const encoder = new TextEncoder();
	const password = encoder.encode(decodeURIComponent(new URL(connectionString).password));
	const key = await crypto.subtle.importKey('raw', password, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const message = encoder.encode(`create-db keep v1:${projectId.replace('proj_', '')}`);
	return toBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, message)));
}

export const randomProof = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export const randomId = () => crypto.randomUUID().replaceAll('-', '');

/** Gives an object the bindings of a test instead of its own. */
export const giveEnv = (stub: DurableObjectStub, testEnv: Record<string, unknown>) =>
	runInDurableObject(stub, (instance) => {
		(instance as unknown as { env: unknown }).env = testEnv;
	});

export const recordOf = (projectId: string) => projectRecord(bindings.PROJECT_EXPIRY, projectId);

export const storedIn = (stub: DurableObjectStub): Promise<Record<string, any>> =>
	runInDurableObject(stub, async (_, state) => Object.fromEntries(await state.storage.list()));

/** An unclaimed project as a create leaves it: deleted in three days, with the hash of one proof. */
export async function newProject({
	deleteAt = Math.floor(Date.now() / 1000) * 1000 + 3 * DAY_MS,
	hashes,
}: { deleteAt?: number; hashes?: string[] } = {}) {
	const id = `proj_${randomId()}`;
	const proof = randomProof();
	const record = recordOf(id);
	await record.open({ deleteAt, proofHashes: hashes ?? [await hashProof(proof)] });
	return { id, proof, deleteAt, record, stored: () => storedIn(record) };
}

/** The connection string of a database. Its password has characters that a URL must encode. */
export const connectionString = (password: string) => `postgres://user:${encodeURIComponent(password)}@db.example.com:5432/postgres`;

/** A database made through `POST /create`, with the proof that its connection string gives. */
export async function createDatabase(services: Services, testEnv: TestEnv, body: Record<string, unknown> = {}) {
	const id = `proj_${randomId()}`;
	const password = `p@ss/${randomId()}`;
	const direct = connectionString(password);
	services.onCreate(() => {
		services.projects.set(id, Date.now());
		const database = { id: `db_${randomId()}`, connections: [{ endpoints: { direct: { connectionString: direct } } }] };
		return Response.json({ data: { id, database } }, { status: 201 });
	});
	const answer = await post('/create', { region: 'us-east-1', name: 'my-db', source: 'cli', ...body }, testEnv);
	return { id, password, proof: await proofOf(direct, id), deleteAt: Date.parse(answer.json().deletionDate), record: recordOf(id) };
}

/** Lets a test decide when a fake answers. */
export function hold() {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { held, release: () => release() };
}
