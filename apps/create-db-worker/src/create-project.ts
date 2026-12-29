import { PosthogEventCapture } from './analytics';
import { type FreebuffClick, clickObjectName } from './freebuff-click';
import { agentOffer } from './keep/offer';
import { proofHashes } from './keep-proof';
import { projectRecord, withDeletionDate, withMember, type ProjectExpiry } from './project-expiry';
import { within } from './time-limit';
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
	/** See `keep/offer.ts`. */
	AGENT_SIGNUP?: string;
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

/** How long an answer waits for the project's record. */
export const RECORD_WAIT_MS = 1000;

type NewProject = { id: string; database?: { connections?: unknown } | null };

/** The project in an answer to a create. Undefined when there is none. */
function projectIn(text: string): NewProject | undefined {
	try {
		const body = JSON.parse(text);
		const project = body.data ?? body;
		return typeof project.id === 'string' && project.id ? project : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Opens the record of a new project: its deletion time, and the proofs its
 * connection strings can make. True when the record is stored with a proof in
 * it. Never throws: without a record, the project is deleted on time and the
 * claim page cannot show when.
 */
export async function openRecord(env: CreateEnv, { ok, text, deleteAt }: CreatedProject): Promise<boolean> {
	const project = ok ? projectIn(text) : undefined;
	if (!project) {
		return false;
	}
	try {
		const hashes = await proofHashes(project.id, project.database?.connections);
		await projectRecord(env.PROJECT_EXPIRY, project.id).open({ deleteAt, proofHashes: hashes });
		return hashes.length > 0;
	} catch {
		console.error('Error storing the deletion time');
		return false;
	}
}

/**
 * The body of the answer to a create: what the Management API returned, the
 * deletion time and, for the command, what its agent offers the user. An offer
 * needs a record that can check a proof, so an answer that may have one waits
 * for `recorded`. No other answer waits.
 */
export async function createAnswer(
	env: CreateEnv,
	{ ok, text, deleteAt }: CreatedProject,
	{ source, recorded }: { source?: string; recorded: Promise<boolean> },
): Promise<string> {
	if (!ok) {
		return text;
	}
	const answer = withDeletionDate(text, deleteAt);
	const project = source === 'cli' ? projectIn(text) : undefined;
	const offer = project && agentOffer(env, project.id);
	if (!offer) {
		return answer;
	}
	const isRecorded = await within(RECORD_WAIT_MS, recorded).catch(() => false);
	return isRecorded ? withMember(answer, 'agentOffer', offer) : answer;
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
 * The work after a create that its answer never waits for: the delete workflow,
 * the data point and the PostHog event. Never throws. Does nothing when the
 * upstream answer is not JSON.
 */
export async function finishCreate(
	env: CreateEnv,
	created: CreatedProject,
	{ region, ttlMs, analytics }: { region: string; ttlMs?: number; analytics?: AnalyticsEvent },
): Promise<void> {
	const { text, deleteAt } = created;
	try {
		const response = JSON.parse(text);
		const project = response.data ?? response;
		const projectID = project.id;

		const workflowPromise = env.DELETE_DB_WORKFLOW.create({
			params: { projectID, ttlMs, deleteAt },
		});

		await Promise.all([workflowPromise, recordUpstreamCall(env, created, { region, analytics })]);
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
