import { WorkflowEntrypoint, WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { parseTtlMsInput, clampTtlMs } from './ttl';
import { deleteUnclaimedProject } from './delete-project';
import type { ProjectExpiry } from './project-expiry';

type Params = {
	projectID: string;
	ttlMs?: number;
	/** When to delete, in epoch milliseconds. Instances created before it existed have only `ttlMs`. */
	deleteAt?: number;
};

/** How far the workflow engine's clock may be ahead of this one. */
const CLOCK_TOLERANCE_MS = 1000;

type Env = {
	INTEGRATION_TOKEN: string;
	PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry>;
};

export class DeleteDbWorkflow extends WorkflowEntrypoint<Env, Params> {
	async run(event: WorkflowEvent<Params>, step: WorkflowStep): Promise<void> {
		const { projectID, ttlMs, deleteAt } = event.payload;

		if (!projectID) {
			throw new Error('No projectID provided.');
		}

		if (typeof deleteAt === 'number' && Number.isFinite(deleteAt)) {
			try {
				await step.sleepUntil('wait until the deletion time', deleteAt);
			} catch (error) {
				// sleepUntil refuses a time in the past: an instance that started
				// after its deletion time, or this call run again once the sleep is
				// over. The time has come either way, so delete now.
				if (Date.now() < deleteAt - CLOCK_TOLERANCE_MS) {
					throw error;
				}
			}
		} else {
			// An instance created before `deleteAt` existed, asleep when this code
			// was deployed. It is run again with this code, and a sleep is found
			// again by its name and duration: change neither.
			const rawTtlMs = parseTtlMsInput(ttlMs);
			const effectiveTtlMs = clampTtlMs(rawTtlMs);
			const effectiveTtlSeconds = Math.ceil(effectiveTtlMs / 1000);

			await step.sleep(`wait ${effectiveTtlSeconds} seconds`, `${effectiveTtlSeconds} seconds`);
		}

		// A step is tried again when it fails. If every try fails, the daily sweep
		// deletes the project.
		await step.do('delete the project unless it was claimed', () => deleteUnclaimedProject(this.env, projectID));
	}
}

export default DeleteDbWorkflow;
