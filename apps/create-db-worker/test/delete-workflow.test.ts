import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DeleteDbWorkflow } from '../src/delete-workflow';

const HOUR_MS = 60 * 60 * 1000;

function steps() {
	return {
		sleep: vi.fn().mockResolvedValue(undefined),
		sleepUntil: vi.fn().mockResolvedValue(undefined),
		do: vi.fn(async (_name: string, callback: () => Promise<unknown>) => callback()),
	};
}

// workerd only constructs a WorkflowEntrypoint itself, so run the method on a stand-in `this`
function runWorkflow(payload: Record<string, unknown>, step = steps()) {
	return DeleteDbWorkflow.prototype.run.call(
		{ env: { INTEGRATION_TOKEN: 'test-token', PROJECT_EXPIRY: expiry } } as any,
		{ payload } as any,
		step as any,
	);
}

const storeOutcome = vi.fn();
const startDeletion = vi.fn();
const expiry = {
	idFromName: (name: string) => name,
	get: (id: string) => ({ storeOutcome: (outcome: string) => storeOutcome(id, outcome), startDeletion: () => startDeletion(id) }),
};

describe('DeleteDbWorkflow', () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	const deletions = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => String(url));

	beforeEach(() => {
		storeOutcome.mockReset().mockResolvedValue(undefined);
		startDeletion.mockReset().mockResolvedValue('delete');
		fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 200 }));
		vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock as any);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('sleeps until the deletion time it was given, then deletes the project', async () => {
		const step = steps();
		const deleteAt = Date.now() + 2 * HOUR_MS;
		step.sleepUntil.mockImplementation(async () => {
			expect(deletions()).toEqual([]);
		});

		await runWorkflow({ projectID: 'proj_1', ttlMs: 2 * HOUR_MS, deleteAt }, step);

		expect(step.sleepUntil).toHaveBeenCalledTimes(1);
		// A fixed step name: it must not depend on the clock or on the project.
		expect(step.sleepUntil).toHaveBeenCalledWith('wait until the deletion time', deleteAt);
		expect(step.sleep).not.toHaveBeenCalled();
		expect(deletions()).toEqual(['https://api.prisma.io/v1/projects/proj_1']);
	});

	// Instances asleep when `deleteAt` was introduced are run again with this
	// code. Their sleep is found again by its name and duration.
	it('keeps the sleep of an instance created without a deletion time exactly as it was', async () => {
		const byDefault = steps();
		await runWorkflow({ projectID: 'proj_1' }, byDefault);
		expect(byDefault.sleep.mock.calls).toEqual([['wait 259200 seconds', '259200 seconds']]);
		expect(byDefault.sleepUntil).not.toHaveBeenCalled();

		const shorter = steps();
		await runWorkflow({ projectID: 'proj_2', ttlMs: 2 * HOUR_MS }, shorter);
		expect(shorter.sleep.mock.calls).toEqual([['wait 7200 seconds', '7200 seconds']]);

		const rounded = steps();
		await runWorkflow({ projectID: 'proj_3', ttlMs: 30 * 60 * 1000 + 1 }, rounded);
		expect(rounded.sleep.mock.calls).toEqual([['wait 1801 seconds', '1801 seconds']]);

		expect(deletions()).toHaveLength(3);
	});

	it('deletes at once when the deletion time has already passed', async () => {
		const step = steps();
		step.sleepUntil.mockRejectedValue(new Error("You can't sleep until a time in the past"));

		await runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() - 1 }, step);

		expect(deletions()).toEqual(['https://api.prisma.io/v1/projects/proj_1']);
	});

	it('deletes when the engine counts the time as passed a moment before this clock does', async () => {
		const step = steps();
		step.sleepUntil.mockRejectedValue(new Error("You can't sleep until a time in the past"));

		await runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + 500 }, step);

		expect(deletions()).toHaveLength(1);
	});

	it('fails without deleting when the sleep fails before the deletion time', async () => {
		const step = steps();
		step.sleepUntil.mockRejectedValue(new Error('engine unavailable'));

		await expect(runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS }, step)).rejects.toThrow('engine unavailable');
		expect(deletions()).toEqual([]);
	});

	it('fails when the project cannot be deleted, or when there is none', async () => {
		fetchMock.mockImplementation(async () => new Response(null, { status: 500, statusText: 'Server Error' }));
		await expect(runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS })).rejects.toThrow('Failed to delete project');

		await expect(runWorkflow({ deleteAt: Date.now() + HOUR_MS })).rejects.toThrow('No projectID provided.');
	});

	it('records a deletion only once the project is deleted', async () => {
		await runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS });
		expect(storeOutcome.mock.calls).toEqual([['proj_1', 'deleted']]);

		storeOutcome.mockClear();
		fetchMock.mockImplementation(async () => new Response(null, { status: 403, statusText: 'Forbidden' }));
		await expect(runWorkflow({ projectID: 'proj_2', deleteAt: Date.now() + HOUR_MS })).rejects.toThrow('Failed to delete project');
		expect(storeOutcome).not.toHaveBeenCalled();
	});

	it('leaves a claimed project alone', async () => {
		startDeletion.mockResolvedValue('claimed');

		await runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS });

		expect(startDeletion.mock.calls).toEqual([['proj_1']]);
		expect(deletions()).toEqual([]);
		expect(storeOutcome).not.toHaveBeenCalled();
	});

	it('leaves a project alone whose deletion time was moved', async () => {
		startDeletion.mockResolvedValue('postponed');

		await expect(runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS })).resolves.toBeUndefined();

		expect(deletions()).toEqual([]);
		expect(storeOutcome).not.toHaveBeenCalled();
	});

	it('reads the claim record after the sleep, in the step that deletes', async () => {
		const step = steps();
		step.sleepUntil.mockImplementation(async () => {
			expect(startDeletion).not.toHaveBeenCalled();
			// Claimed while the workflow slept.
			startDeletion.mockResolvedValue('claimed');
		});

		await runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS }, step);

		expect(step.do.mock.calls.map(([name]) => name)).toEqual(['delete the project unless it was claimed']);
		expect(deletions()).toEqual([]);
	});

	it('does not delete when the claim record cannot be read', async () => {
		startDeletion.mockRejectedValue(new Error('storage down'));

		await expect(runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS })).rejects.toThrow('storage down');
		expect(deletions()).toEqual([]);
	});

	it('finishes without a record when the project is already gone', async () => {
		fetchMock.mockImplementation(async () => new Response(null, { status: 404, statusText: 'Not Found' }));

		await expect(runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS })).resolves.toBeUndefined();
		// It may have been claimed or deleted: the record must not say which.
		expect(storeOutcome).not.toHaveBeenCalled();
	});

	it('finishes when the deletion cannot be recorded, so the project is not deleted twice', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		storeOutcome.mockRejectedValue(new Error('storage down'));
		await expect(runWorkflow({ projectID: 'proj_1', deleteAt: Date.now() + HOUR_MS })).resolves.toBeUndefined();
		expect(deletions()).toHaveLength(1);
	});
});
