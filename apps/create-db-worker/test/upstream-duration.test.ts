import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { handler as worker } from '../src/index';
import { withDeletionDate } from '../src/project-expiry';

const UPSTREAM = 'https://api.prisma.io/v1/projects';
const POSTHOG = 'https://posthog.example.com/capture';
const HEADERS_MS = 1200;
const BODY_MS = 800;
const CONNECTION_STRING = 'postgres://user:secret@db.example.com:5432/postgres';
const CREATED = JSON.stringify({ data: { id: 'proj_123', database: { connectionString: CONNECTION_STRING } } });
const FAILED = '{"error":{"code":"internal","message":"upstream detail"}}';

/** Moves only when a test says so, like the clock in a deployed Worker. */
let clock = 0;

/** An upstream answer whose headers and body each take time to arrive. */
function upstreamAnswer(text: string, status: number): Response {
	clock += HEADERS_MS;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				clock += BODY_MS;
				controller.enqueue(new TextEncoder().encode(text));
				controller.close();
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(body, { status });
}

async function create(upstream: () => Response, body: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
	const events: { event: string; properties: Record<string, unknown> }[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		if (String(input) === UPSTREAM) {
			return upstream();
		}
		expect(String(input)).toBe(POSTHOG);
		events.push(JSON.parse(init?.body as string));
		return new Response(null, { status: 200 });
	});

	const writeDataPoint = vi.fn();
	// The background work takes time as well, which must not be counted.
	const createWorkflow = vi.fn(async (_options: { params: { deleteAt: number } }) => {
		clock += 5000;
	});
	const testEnv = {
		...env,
		INTEGRATION_TOKEN: 'test-token',
		CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
		CREATE_DB_DATASET: { writeDataPoint },
		DELETE_DB_WORKFLOW: { create: createWorkflow },
		POSTHOG_API_KEY: 'key',
		POSTHOG_API_HOST: 'https://posthog.example.com',
		...overrides,
	};

	const ctx = createExecutionContext();
	const request = new Request('https://worker.example.com/create', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
		body: JSON.stringify({ region: 'us-east-1', name: 'my-db', ...body }),
	});
	const answer = await worker.fetch(request, testEnv as any, ctx).then(
		async (res) => ({ res, text: await res.text(), error: undefined }),
		(error: unknown) => ({ res: undefined, text: undefined, error }),
	);
	await waitOnExecutionContext(ctx);
	return { ...answer, events, writeDataPoint, createWorkflow };
}

const withEvent = { analytics: { eventName: 'web:created', properties: { region: 'us-east-1' } } };

describe('upstream create duration', () => {
	beforeEach(() => {
		clock = 1000;
		vi.spyOn(performance, 'now').mockImplementation(() => clock);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('records the time until the upstream body is read, and the status', async () => {
		const { events, writeDataPoint } = await create(() => upstreamAnswer(CREATED, 201), withEvent);

		expect(writeDataPoint).toHaveBeenCalledOnce();
		expect(writeDataPoint.mock.calls[0]?.[0].doubles).toEqual([HEADERS_MS + BODY_MS, 201]);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			event: 'web:created',
			properties: { region: 'us-east-1', 'upstream-duration-ms': HEADERS_MS + BODY_MS, 'upstream-status-code': 201 },
		});
	});

	it('records an upstream error status in the same event and data point', async () => {
		const { res, text, events, writeDataPoint } = await create(() => upstreamAnswer(FAILED, 500), withEvent);

		expect(writeDataPoint.mock.calls[0]?.[0].doubles).toEqual([HEADERS_MS + BODY_MS, 500]);
		expect(events[0]?.properties).toMatchObject({ 'upstream-duration-ms': HEADERS_MS + BODY_MS, 'upstream-status-code': 500 });
		expect(res?.status).toBe(500);
		expect(text).toBe(FAILED);
	});

	it('passes a thrown upstream call on and records nothing', async () => {
		const failure = new TypeError('Network connection lost.');
		const { error, events, writeDataPoint, createWorkflow } = await create(() => {
			throw failure;
		}, withEvent);

		expect(error).toBe(failure);
		expect(events).toEqual([]);
		expect(writeDataPoint).not.toHaveBeenCalled();
		expect(createWorkflow).not.toHaveBeenCalled();
	});

	it('records nothing for an answer that is not JSON', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { res, text, events, writeDataPoint } = await create(() => upstreamAnswer('error code: 1016', 530), withEvent);

		expect(res?.status).toBe(530);
		expect(text).toBe('error code: 1016');
		expect(events).toEqual([]);
		expect(writeDataPoint).not.toHaveBeenCalled();
	});

	it('keeps the existing positions of the data point', async () => {
		const { writeDataPoint } = await create(() => upstreamAnswer(CREATED, 201));

		expect(writeDataPoint.mock.calls[0]?.[0]).toEqual({
			blobs: ['database_created', 'us-east-1'],
			doubles: [HEADERS_MS + BODY_MS, 201],
			indexes: ['create_db'],
		});
	});

	it.each([
		['eu-central-1', 'eu-central-1'],
		['ap-southeast-1', 'ap-southeast-1'],
		['not a region', 'other'],
		['x'.repeat(20_000), 'other'],
		[42, 'other'],
	])('records the region of the request (%#)', async (region, label) => {
		const { writeDataPoint } = await create(() => upstreamAnswer(FAILED, 400), { region });

		expect(writeDataPoint.mock.calls[0]?.[0].blobs).toEqual(['database_created', label]);
	});

	it('adds nothing but the duration and the status to the event', async () => {
		const { events } = await create(() => upstreamAnswer(CREATED, 201), withEvent);

		expect(Object.keys(events[0]!.properties).sort()).toEqual([
			'$process_person_profile',
			'region',
			'upstream-duration-ms',
			'upstream-status-code',
		]);
		expect(JSON.stringify(events)).not.toMatch(/secret|proj_123|203\.0\.113\.7|test-token/);
	});

	it('sends no event when the create request names none', async () => {
		const { events } = await create(() => upstreamAnswer(CREATED, 201));
		expect(events).toEqual([]);
	});

	it('leaves the response as it was', async () => {
		const { res, text, createWorkflow } = await create(() => upstreamAnswer(CREATED, 201), withEvent);
		const { deleteAt } = createWorkflow.mock.calls[0]![0].params;

		expect(res?.status).toBe(201);
		expect([...res!.headers]).toEqual([['content-type', 'application/json']]);
		expect(text).toBe(withDeletionDate(CREATED, deleteAt));
		expect(text).toBe(`${CREATED.slice(0, -1)},"deletionDate":"${new Date(deleteAt).toISOString().replace('.000Z', 'Z')}"}`);
	});

	it('answers the create when the data point cannot be written', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const writeDataPoint = vi.fn(() => {
			throw new Error('unavailable');
		});
		const { res } = await create(() => upstreamAnswer(CREATED, 201), {}, { CREATE_DB_DATASET: { writeDataPoint } });

		expect(res?.status).toBe(201);
		expect(writeDataPoint).toHaveBeenCalledOnce();
		expect(error).toHaveBeenCalledWith('Error in background tasks:', expect.any(Error));
	});

	it('answers without waiting for the background work', async () => {
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => upstreamAnswer(CREATED, 201));
		const testEnv = {
			...env,
			INTEGRATION_TOKEN: 'test-token',
			CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
			CREATE_DB_DATASET: { writeDataPoint: vi.fn() },
			DELETE_DB_WORKFLOW: { create: vi.fn(() => held) },
		};
		const ctx = createExecutionContext();
		const request = new Request('https://worker.example.com/create', {
			method: 'POST',
			body: JSON.stringify({ region: 'us-east-1', name: 'my-db' }),
		});

		const res = await worker.fetch(request, testEnv as any, ctx);
		expect(res.status).toBe(201);
		release();
		await waitOnExecutionContext(ctx);
	});
});
