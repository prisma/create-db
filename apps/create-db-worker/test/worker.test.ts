import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { handler as worker } from '../src/index';
import { MAX_TTL_MS } from '../src/ttl';
import wranglerConfig from '../wrangler.jsonc?raw';

const mockEnv = {
	...env,
	INTEGRATION_TOKEN: 'test-token',
	CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
	PROGRAMMATIC_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
	CREATE_DB_DATASET: { writeDataPoint: vi.fn().mockResolvedValue(undefined) },
	DELETE_DB_WORKFLOW: { create: vi.fn().mockResolvedValue(undefined) },
	DELETE_STALE_WORKFLOW: { create: vi.fn().mockResolvedValue(undefined) },
	POSTHOG_API_KEY: undefined,
	POSTHOG_API_HOST: undefined,
};

function makeRequest(path: string, options: RequestInit = {}) {
	return new Request(`https://worker.example.com${path}`, options);
}

describe('GET /health', () => {
	it('returns 200 with status ok', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(makeRequest('/health'), mockEnv as any, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		const body = await res.json<{ status: string; service: string; idempotencyKeys: boolean }>();
		expect(body.status).toBe('ok');
		expect(body.service).toBe('create-db');
		// The CLI reads this to decide whether to send an Idempotency-Key.
		expect(body.idempotencyKeys).toBe(true);
	});
});

describe('GET /test', () => {
	it('returns 200 with rate limit pass message', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(makeRequest('/test'), mockEnv as any, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		const body = await res.json<{ status: string }>();
		expect(body.status).toBe('success');
	});
});


describe('POST /create', () => {
	beforeEach(() => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ data: { id: 'proj_123' } }), { status: 201 }),
		);
	});

	it('returns 400 for invalid JSON', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			makeRequest('/create', { method: 'POST', body: 'bad' }),
			mockEnv as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(400);
	});

	it('returns 400 when region is missing', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			makeRequest('/create', {
				method: 'POST',
				body: JSON.stringify({ name: 'my-db' }),
				headers: { 'Content-Type': 'application/json' },
			}),
			mockEnv as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(400);
	});

	it('returns 400 when name is missing', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			makeRequest('/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1' }),
				headers: { 'Content-Type': 'application/json' },
			}),
			mockEnv as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(400);
	});

	it('returns 400 for invalid ttlMs type', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			makeRequest('/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1', name: 'my-db', ttlMs: 'bad' }),
				headers: { 'Content-Type': 'application/json' },
			}),
			mockEnv as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(400);
	});

	it('returns 400 for ttlMs out of range', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			makeRequest('/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1', name: 'my-db', ttlMs: 1000 }),
				headers: { 'Content-Type': 'application/json' },
			}),
			mockEnv as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(400);
	});

	it('proxies the Prisma API response on success', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			makeRequest('/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1', name: 'my-db' }),
				headers: { 'Content-Type': 'application/json' },
			}),
			mockEnv as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(201);
	});

	describe('deletion time', () => {
		const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
		// A clock reading with milliseconds, so the rounding shows.
		const now = Math.floor(Date.now() / 1000) * 1000 + 123;

		type Created = { data?: { id: string; database?: unknown }; deletionDate?: string };

		async function create(body: Record<string, unknown> = {}, testEnv: Record<string, unknown> = mockEnv) {
			mockEnv.DELETE_DB_WORKFLOW.create.mockClear();
			const ctx = createExecutionContext();
			const res = await worker.fetch(
				makeRequest('/create', {
					method: 'POST',
					body: JSON.stringify({ region: 'us-east-1', name: 'my-db', ...body }),
					headers: { 'Content-Type': 'application/json' },
				}),
				testEnv as any,
				ctx,
			);
			await waitOnExecutionContext(ctx);
			return { res, params: mockEnv.DELETE_DB_WORKFLOW.create.mock.calls[0]?.[0]?.params };
		}

		beforeEach(() => {
			vi.spyOn(Date, 'now').mockReturnValue(now);
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		it('returns the time the delete workflow is scheduled for, in UTC to the second', async () => {
			const database = { name: 'my-db', connections: [{ endpoints: { direct: { port: 5432 } } }] };
			vi.spyOn(globalThis, 'fetch').mockResolvedValue(
				new Response(JSON.stringify({ data: { id: 'proj_123', database } }), { status: 201 }),
			);

			const { res, params } = await create();
			const body = await res.json<Created>();

			// What the Management API answered is still there, unchanged.
			expect(body.data).toEqual({ id: 'proj_123', database });
			expect(body.deletionDate).toMatch(ISO_SECONDS);
			expect(params).toMatchObject({ projectID: 'proj_123' });
			expect(Date.parse(body.deletionDate!)).toBe(params.deleteAt);
		});

		it('is 72 hours after creation by default, never earlier', async () => {
			const { res, params } = await create();

			expect(params.deleteAt).toBe(now - 123 + 1000 + MAX_TTL_MS);
			expect(params.deleteAt).toBeGreaterThanOrEqual(now + MAX_TTL_MS);
			expect((await res.json<Created>()).deletionDate).toBe(new Date(params.deleteAt).toISOString().replace('.000Z', 'Z'));
		});

		it('follows a shorter lifetime', async () => {
			const twoHours = 2 * 60 * 60 * 1000;
			const { res, params } = await create({ ttlMs: twoHours });

			expect(params).toMatchObject({ ttlMs: twoHours, deleteAt: now - 123 + 1000 + twoHours });
			expect(Date.parse((await res.json<Created>()).deletionDate!)).toBe(params.deleteAt);
		});

		it('passes a failed creation on as it is, without a deletion time', async () => {
			const failure = '{"error":{"code":"internal","message":"upstream detail"}}';
			vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(failure, { status: 500 }));

			const { res } = await create();

			expect(res.status).toBe(500);
			expect(await res.text()).toBe(failure);
		});

		it('passes on an answer without a project as it is', async () => {
			for (const answer of ['not json', '[]', '{"data":{}}', '"proj_123"']) {
				vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(answer, { status: 201 }));
				const { res } = await create();
				expect(await res.text()).toBe(answer);
			}
		});

		it('creates the database and schedules its deletion when the time cannot be kept for the claim page', async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const failing = { open: () => Promise.reject(new Error('unavailable')) };

			const { res, params } = await create(
				{},
				{ ...mockEnv, PROJECT_EXPIRY: { idFromName: (name: string) => name, get: () => failing } },
			);

			expect(res.status).toBe(201);
			expect(Date.parse((await res.json<Created>()).deletionDate!)).toBe(params.deleteAt);
			expect(error).toHaveBeenCalledWith('Error storing the deletion time');
			expect(mockEnv.CREATE_DB_DATASET.writeDataPoint).toHaveBeenCalled();
		});
	});
});

describe('unknown routes', () => {
	it('returns 405 for unmatched paths', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(makeRequest('/unknown'), mockEnv as any, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(405);
	});
});

describe('rate limiting', () => {
	it('returns 429 when rate limiter blocks the request', async () => {
		const rateLimitedEnv = {
			...mockEnv,
			CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: false }) },
		};
		const ctx = createExecutionContext();
		const res = await worker.fetch(makeRequest('/create', { method: 'POST' }), rateLimitedEnv as any, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(429);
	});
});

describe('the limiters in wrangler.jsonc', () => {
	it('have a counter of their own each', () => {
		const numbers = [...wranglerConfig.matchAll(/"namespace_id": "(\d+)"/g)].map(([, number]) => number);
		expect(wranglerConfig).toContain('"name": "KEEP_RATE_LIMITER"');
		expect(numbers).toHaveLength(5);
		expect(new Set(numbers).size).toBe(5);
	});
});

describe('POST /create over the programmatic limit', () => {
	it('names the limit that wrangler.jsonc sets', async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			makeRequest('/create', {
				method: 'POST',
				body: JSON.stringify({ region: 'us-east-1', name: 'my-db', source: 'programmatic' }),
				headers: { 'Content-Type': 'application/json' },
			}),
			{ ...mockEnv, PROGRAMMATIC_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: false }) } } as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		const limit = wranglerConfig.match(/"PROGRAMMATIC_RATE_LIMITER"[\s\S]*?"limit": (\d+)/)?.[1];
		expect(limit).toBeDefined();
		expect(res.status).toBe(429);
		const body = await res.json<{ message: string; rateLimitInfo: { maxRequests: number } }>();
		expect(body.message).toContain(`up to ${limit} databases per minute`);
		expect(body.rateLimitInfo.maxRequests).toBe(Number(limit));
	});
});
