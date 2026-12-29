import { PosthogEventCapture } from './analytics';
import { type FreebuffClick, clickObjectName } from './freebuff-click';
import { proofHashes } from './keep-proof';
import { projectRecord, type ProjectExpiry } from './project-expiry';
import { clampTtlMs } from './ttl';

/** The bindings a create needs, in the worker and in the `IdempotentCreate` object. */
export type CreateEnv = {
	INTEGRATION_TOKEN: string;
	DELETE_DB_WORKFLOW: Workflow;
	CREATE_DB_DATASET: AnalyticsEngineDataset;
	FREEBUFF_CLICK: DurableObjectNamespace<FreebuffClick>;
	PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry>;
	POSTHOG_API_KEY?: string;
	POSTHOG_API_HOST?: string;
};

export type AnalyticsEvent = { eventName?: string; properties?: Record<string, unknown> };

/** The Management API's answer to a create, with what this worker measured and decided. */
export type CreatedProject = {
	status: number;
	ok: boolean;
	text: string;
	upstreamDurationMs: number;
	/** When the database is deleted unless it is claimed, in epoch milliseconds. */
	deleteAt: number;
};

/** The one upstream call that creates a project. Throws when no complete answer arrives. */
export async function createProject(
	env: CreateEnv,
	{ region, name, userAgent, ttlMs }: { region: string; name: string; userAgent?: string; ttlMs?: number },
	signal?: AbortSignal,
): Promise<CreatedProject> {
	// Workers only move the clock on I/O, so the two readings are the time
	// spent waiting for the Management API, from the request to the end of
	// its answer.
	const upstreamStartedAt = performance.now();
	const prismaResponse = await fetch('https://api.prisma.io/v1/projects', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${env.INTEGRATION_TOKEN}`,
			'User-Agent': userAgent || '',
		},
		body: JSON.stringify({
			region,
			name,
		}),
		...(signal ? { signal } : {}),
	});

	const text = await prismaResponse.text();
	const upstreamDurationMs = Math.round(performance.now() - upstreamStartedAt);

	// The one deletion time of this database, on this worker's clock: the
	// delete workflow sleeps until it, the response returns it and the claim
	// page reads it. Rounded up to a whole second, so never before the
	// lifetime that was asked for is over.
	const deleteAt = Math.ceil((Date.now() + clampTtlMs(ttlMs)) / 1000) * 1000;

	return { status: prismaResponse.status, ok: prismaResponse.ok, text, upstreamDurationMs, deleteAt };
}

/**
 * Opens the record of a new project: its deletion time, and the proofs its
 * connection strings can make. Never throws: without a record, the project is
 * deleted on time and the claim page cannot show when.
 */
async function openRecord(env: CreateEnv, projectID: unknown, deleteAt: number, connections: unknown): Promise<void> {
	if (typeof projectID !== 'string' || !projectID) {
		return;
	}
	try {
		await projectRecord(env.PROJECT_EXPIRY, projectID).open({
			deleteAt,
			proofHashes: await proofHashes(projectID, connections),
		});
	} catch {
		console.error('Error storing the deletion time');
	}
}

/**
 * The region of a create request for the data point. It is the caller's own
 * text, so anything that does not look like a region is stored as `other`.
 */
function regionLabel(region: unknown): string {
	return typeof region === 'string' && /^[a-z]{2}-[a-z]{4,10}-\d$/.test(region) ? region : 'other';
}

/**
 * Writes the duration and the status of the upstream call to the data point and
 * the PostHog event, and the requested region to the data point.
 */
export async function recordUpstreamCall(
	env: CreateEnv,
	{ status, upstreamDurationMs }: CreatedProject,
	{ region, analytics: event }: { region: string; analytics?: AnalyticsEvent },
): Promise<void> {
	const analyticsPromise = env.CREATE_DB_DATASET.writeDataPoint({
		// Queries read these by position (blob1, double1, ...): only append.
		blobs: ['database_created', regionLabel(region)],
		doubles: [upstreamDurationMs, status],
		indexes: ['create_db'],
	});

	const posthogPromise = event?.eventName
		? new PosthogEventCapture(env)
				.capture(event.eventName, {
					...event.properties,
					'upstream-duration-ms': upstreamDurationMs,
					'upstream-status-code': status,
				})
				.catch((e) => console.error('Error sending PostHog analytics:', e))
		: Promise.resolve();

	await Promise.all([analyticsPromise, posthogPromise]);
}

/**
 * The work after a create that its answer does not wait for: the delete
 * workflow, the project's record, the data point and the PostHog event. Never
 * throws. Does nothing when the upstream answer is not JSON.
 */
export async function finishCreate(
	env: CreateEnv,
	created: CreatedProject,
	{ region, ttlMs, analytics }: { region: string; ttlMs?: number; analytics?: AnalyticsEvent },
): Promise<void> {
	const { ok, text, deleteAt } = created;
	try {
		const response = JSON.parse(text);
		const project = response.data ?? response;
		const projectID = project.id;

		const workflowPromise = env.DELETE_DB_WORKFLOW.create({
			params: { projectID, ttlMs, deleteAt },
		});

		const expiryPromise = ok ? openRecord(env, projectID, deleteAt, project.database?.connections) : Promise.resolve();

		await Promise.all([workflowPromise, expiryPromise, recordUpstreamCall(env, created, { region, analytics })]);
	} catch (e) {
		console.error('Error in background tasks:', e);
	}
}

/**
 * Only for a database created from a Freebuff ad: stores the click id under the
 * project, so a claim always finds it, and the project under the click id, so
 * Freebuff's claim button does. Never throws: a failure here must not fail the
 * creation.
 */
export async function storeFreebuffClick(env: CreateEnv, freebuffClickId: string, { text, deleteAt }: CreatedProject): Promise<void> {
	try {
		const created = JSON.parse(text);
		const projectID = created.data ? created.data.id : created.id;
		if (projectID) {
			const clicks = env.FREEBUFF_CLICK;
			await Promise.all([
				clicks.get(clicks.idFromName(projectID)).store(freebuffClickId, deleteAt),
				clicks.get(clicks.idFromName(clickObjectName(freebuffClickId))).linkProject(projectID, deleteAt),
			]);
		}
	} catch {
		console.error('Error storing the Freebuff click id');
	}
}
