import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DeleteStaleProjectsWorkflow } from '../src/delete-stale-workflow';
import { MAX_TTL_MS } from '../src/ttl';

const HOUR_MS = 60 * 60 * 1000;
const MAX_TTL_HOURS = MAX_TTL_MS / HOUR_MS;

function hoursAgo(hours: number) {
	return new Date(Date.now() - hours * HOUR_MS).toISOString();
}

function page(data: { id: string; createdAt: string }[], nextCursor: string | null) {
	return new Response(
		JSON.stringify({
			data: data.map((project) => ({ ...project, name: project.id })),
			pagination: { hasMore: nextCursor !== null, nextCursor },
		}),
	);
}

const storeOutcome = vi.fn().mockResolvedValue(undefined);
const expiry = { idFromName: (name: string) => name, get: (id: string) => ({ storeOutcome: (outcome: string) => storeOutcome(id, outcome) }) };

async function runWorkflow() {
	const stepNames: string[] = [];
	const step = {
		do: async (name: string, callback: () => Promise<unknown>) => {
			stepNames.push(name);
			return callback();
		},
	};
	// workerd only constructs a WorkflowEntrypoint itself, so run the method on a stand-in `this`
	await DeleteStaleProjectsWorkflow.prototype.run.call(
		{ env: { INTEGRATION_TOKEN: 'test-token', PROJECT_EXPIRY: expiry } } as any,
		{} as any,
		step as any,
	);
	return stepNames;
}

describe('DeleteStaleProjectsWorkflow', () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	function requestsTo(method: string) {
		return fetchMock.mock.calls.filter(([, init]) => init?.method === method).map(([url]) => new URL(url));
	}

	beforeEach(() => {
		fetchMock = vi.fn();
		vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
	});

	it('walks every page and deletes stale projects from all of them', async () => {
		fetchMock
			.mockResolvedValueOnce(
				page(
					[
						{ id: 'stale-1', createdAt: hoursAgo(MAX_TTL_HOURS + 6) },
						{ id: 'fresh-1', createdAt: hoursAgo(2) },
						{ id: 'fresh-2', createdAt: hoursAgo(25) },
					],
					'fresh-2',
				),
			)
			.mockResolvedValueOnce(page([{ id: 'stale-2', createdAt: hoursAgo(MAX_TTL_HOURS + 1) }], null))
			.mockImplementation(async () => new Response(null, { status: 200 }));

		const stepNames = await runWorkflow();

		const lists = requestsTo('GET');
		expect(lists).toHaveLength(2);
		expect(lists[0].searchParams.get('cursor')).toBeNull();
		expect(lists[1].searchParams.get('cursor')).toBe('fresh-2');

		expect(requestsTo('DELETE').map((url) => url.pathname)).toEqual([
			'/v1/projects/stale-1',
			'/v1/projects/stale-2',
		]);

		expect(storeOutcome.mock.calls).toEqual([
			['stale-1', 'deleted'],
			['stale-2', 'deleted'],
		]);

		expect(new Set(stepNames).size).toBe(stepNames.length);
	});

	it('stops after one page when there are no more projects', async () => {
		fetchMock.mockResolvedValueOnce(page([{ id: 'fresh-1', createdAt: hoursAgo(1) }], null));

		await runWorkflow();

		expect(requestsTo('GET')).toHaveLength(1);
		expect(requestsTo('DELETE')).toHaveLength(0);
	});

	it('fails when the API reports more pages without advancing the cursor', async () => {
		fetchMock
			.mockResolvedValueOnce(page([{ id: 'stale-1', createdAt: hoursAgo(MAX_TTL_HOURS + 6) }], 'stale-1'))
			.mockResolvedValueOnce(page([{ id: 'stale-1', createdAt: hoursAgo(MAX_TTL_HOURS + 6) }], 'stale-1'));

		await expect(runWorkflow()).rejects.toThrow('without a new cursor');
		expect(requestsTo('DELETE')).toHaveLength(0);
	});

	it('fails when the API reports more pages with no cursor', async () => {
		fetchMock.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					data: [{ id: 'stale-1', name: 'stale-1', createdAt: hoursAgo(MAX_TTL_HOURS + 6) }],
					pagination: { hasMore: true, nextCursor: null },
				}),
			),
		);

		await expect(runWorkflow()).rejects.toThrow('without a new cursor');
		expect(requestsTo('DELETE')).toHaveLength(0);
	});

	it('fails when a page cannot be fetched', async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 500, statusText: 'Server Error' }));

		await expect(runWorkflow()).rejects.toThrow('Failed to fetch projects');
	});
});
