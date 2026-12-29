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
const startDeletion = vi.fn();
const read = vi.fn();
const expiry = {
	idFromName: (name: string) => name,
	get: (id: string) => ({
		storeOutcome: (outcome: string) => storeOutcome(id, outcome),
		startDeletion: () => startDeletion(id),
		read: () => read(id),
	}),
};
const POSTHOG = { POSTHOG_API_HOST: 'https://posthog.example.test', POSTHOG_API_KEY: 'phc_test' };

async function runWorkflow(extraEnv: Record<string, unknown> = {}) {
	const stepNames: string[] = [];
	const step = {
		do: async (name: string, callback: () => Promise<unknown>) => {
			stepNames.push(name);
			return callback();
		},
	};
	// workerd only constructs a WorkflowEntrypoint itself, so run the method on a stand-in `this`
	await DeleteStaleProjectsWorkflow.prototype.run.call(
		{ env: { INTEGRATION_TOKEN: 'test-token', PROJECT_EXPIRY: expiry, ...extraEnv } } as any,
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
		storeOutcome.mockClear();
		startDeletion.mockReset().mockResolvedValue('delete');
		read.mockReset().mockResolvedValue(null);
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
			['proj_stale-1', 'deleted'],
			['proj_stale-2', 'deleted'],
		]);

		expect(new Set(stepNames).size).toBe(stepNames.length);
	});

	it("leaves a project that has just expired to its own workflow", async () => {
		fetchMock
			.mockResolvedValueOnce(
				page(
					[
						{ id: 'just-expired', createdAt: hoursAgo(MAX_TTL_HOURS + 0.2) },
						{ id: 'left-behind', createdAt: hoursAgo(MAX_TTL_HOURS + 0.3) },
					],
					null,
				),
			)
			.mockImplementation(async () => new Response(null, { status: 200 }));

		await runWorkflow();

		expect(requestsTo('DELETE').map((url) => url.pathname)).toEqual(['/v1/projects/left-behind']);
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

	/** Three stale projects: one is deleted, one is claimed, and `bad` cannot be deleted. */
	function mixedSweep(bad = 500) {
		startDeletion.mockImplementation(async (id: string) => (id === 'proj_claimed-1' ? 'claimed' : 'delete'));
		fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => {
			const { host, pathname } = new URL(url);
			if (host === 'posthog.example.test') return new Response(null, { status: 200 });
			if (init?.method === 'GET') {
				return page(
					['bad', 'claimed-1', 'stale-1'].map((id) => ({ id, createdAt: hoursAgo(MAX_TTL_HOURS + 1) })),
					null,
				);
			}
			return new Response(null, { status: pathname.endsWith('/bad') ? bad : 200 });
		});
	}

	function sweepEvent() {
		const call = fetchMock.mock.calls.find(([url]) => String(url).startsWith(POSTHOG.POSTHOG_API_HOST));
		return call && JSON.parse(call[1].body);
	}

	it('goes on after a project that cannot be deleted, then fails', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mixedSweep();

		await expect(runWorkflow(POSTHOG)).rejects.toThrow('Failed to delete 1 of 3 stale projects');

		expect(requestsTo('DELETE').map((url) => url.pathname)).toEqual(['/v1/projects/bad', '/v1/projects/stale-1']);
		expect(storeOutcome.mock.calls).toEqual([['proj_stale-1', 'deleted']]);
		expect(sweepEvent()).toMatchObject({
			event: 'create_db:sweep_finished',
			properties: {
				'total-projects': 3,
				'stale-projects': 3,
				'deleted-projects': 1,
				'claimed-projects': 1,
				'postponed-projects': 0,
				'gone-projects': 0,
				'failed-projects': 1,
			},
		});
	});

	it('leaves a project with a later deletion time alone, without a step for it', async () => {
		mixedSweep();
		read.mockImplementation(async (id: string) => (id === 'proj_bad' ? Date.now() + 5 * HOUR_MS : null));

		const stepNames = await runWorkflow(POSTHOG);

		expect(stepNames).toEqual([
			'fetch-projects-0',
			'read-deletion-times-0',
			'delete-project-claimed-1',
			'delete-project-stale-1',
			'report the sweep',
		]);
		expect(requestsTo('DELETE').map((url) => url.pathname)).toEqual(['/v1/projects/stale-1']);
		expect(sweepEvent().properties).toMatchObject({ 'stale-projects': 3, 'postponed-projects': 1, 'deleted-projects': 1 });
	});

	it('asks again right before a deletion when a time could not be read, or was moved during the sweep', async () => {
		mixedSweep();
		read.mockImplementation(async (id: string) => {
			if (id === 'proj_bad') throw new Error('storage down');
			return null;
		});
		startDeletion.mockResolvedValue('postponed');

		await runWorkflow(POSTHOG);

		expect(startDeletion.mock.calls).toEqual([['proj_bad'], ['proj_claimed-1'], ['proj_stale-1']]);
		expect(requestsTo('DELETE')).toEqual([]);
		expect(sweepEvent().properties).toMatchObject({ 'postponed-projects': 3, 'deleted-projects': 0 });
	});

	it('reads the deletion times of many projects in few steps', async () => {
		fetchMock
			.mockResolvedValueOnce(
				page(
					Array.from({ length: 501 }, (_, index) => ({ id: `proj_${index}`, createdAt: hoursAgo(MAX_TTL_HOURS + 1) })),
					null,
				),
			)
			.mockImplementation(async () => new Response(null, { status: 200 }));
		read.mockResolvedValue(Date.now() + 5 * HOUR_MS);

		expect(await runWorkflow(POSTHOG)).toEqual(['fetch-projects-0', 'read-deletion-times-0', 'read-deletion-times-1', 'report the sweep']);
		expect(requestsTo('DELETE')).toEqual([]);
	});

	it('counts a project that is already gone, and does not fail', async () => {
		mixedSweep(404);

		await runWorkflow(POSTHOG);

		expect(sweepEvent().properties).toMatchObject({ 'gone-projects': 1, 'failed-projects': 0 });
	});

	it('finishes when the sweep cannot be reported', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		fetchMock.mockImplementation(async (url: string | URL) =>
			String(url).startsWith(POSTHOG.POSTHOG_API_HOST) ? new Response(null, { status: 503 }) : page([], null),
		);

		await expect(runWorkflow(POSTHOG)).resolves.toBeDefined();
	});
});
