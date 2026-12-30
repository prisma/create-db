import { PosthogEventCapture } from '../analytics';
import type { FreebuffClick } from '../freebuff-click';
import { projectRecord, type ProjectExpiry } from '../project-expiry';
import type { AgentSignupEnv } from './offer';
import type { PlatformEnv } from './platform';

export type KeepEnv = PlatformEnv &
	AgentSignupEnv & {
		KEEP_RATE_LIMITER: RateLimit;
		PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry>;
		FREEBUFF_CLICK: DurableObjectNamespace<FreebuffClick>;
		DELETE_DB_WORKFLOW: Workflow;
		POSTHOG_API_KEY?: string;
		POSTHOG_API_HOST?: string;
	};

export type KeepContext = { env: KeepEnv; ctx: Pick<ExecutionContext, 'waitUntil'> };

/** Finishes this work also when the command or the browser that waits for it is gone. */
export function goesOn<T>({ ctx }: KeepContext, work: Promise<T>): Promise<T> {
	ctx.waitUntil(work.catch(() => {}));
	return work;
}

/** For work that no answer waits for. A failure only leaves this line in the log. */
function inBackground({ ctx }: KeepContext, failureText: string, work: () => Promise<unknown>): void {
	const finish = async () => {
		try {
			await work();
		} catch {
			console.error(failureText);
		}
	};
	ctx.waitUntil(finish());
}

/**
 * Starts a delete workflow for a new deletion time. The workflow that waits for
 * the old one cannot be changed: it wakes up, asks the project's record and ends.
 */
export function scheduleDeletion(context: KeepContext, projectId: string, deleteAt: number): void {
	inBackground(context, '[keep] could not start a delete workflow', () =>
		context.env.DELETE_DB_WORKFLOW.create({ params: { projectID: projectId, deleteAt } }),
	);
}

const freebuffClick = ({ FREEBUFF_CLICK: clicks }: KeepEnv, projectId: string) => clicks.get(clicks.idFromName(projectId));

/** Does nothing for a project that did not come from a Freebuff ad. */
export function extendFreebuffClick(context: KeepContext, projectId: string, deleteAt: number): void {
	inBackground(context, '[keep] could not extend a Freebuff click', () =>
		freebuffClick(context.env, projectId).extend(projectId, deleteAt),
	);
}

/** Does nothing for a project that did not come from a Freebuff ad. The workspace id has no `wksp_`. */
export function reportClaimToFreebuff(context: KeepContext, projectId: string, workspaceId: string): void {
	inBackground(context, '[keep] could not report a claim to Freebuff', () => freebuffClick(context.env, projectId).reportClaim(projectId));
	inBackground(context, '[keep] could not link a workspace to Freebuff', () =>
		freebuffClick(context.env, projectId).linkWorkspace(projectId, workspaceId),
	);
}

type KeepEvent = 'keep_requested' | 'keep_failed' | 'keep_page_viewed' | 'keep_declined' | 'claim_successful';

/** Which project a call is about, if it is known, and whether the call may send events. */
export type Subject = { projectId?: string; telemetry: boolean };

/**
 * Sends an event, unless somebody asked to keep this project with telemetry
 * off. The project's record knows that, so an event waits for its answer.
 */
export function sendEvent(
	context: KeepContext,
	{ projectId, telemetry }: Subject,
	event: KeepEvent,
	properties: Record<string, unknown>,
): void {
	if (!telemetry) {
		return;
	}
	const { env } = context;
	inBackground(context, '[keep] could not send an event', async () => {
		if (projectId && (await projectRecord(env.PROJECT_EXPIRY, projectId).readDates()).noEvents) {
			return;
		}
		await new PosthogEventCapture(env).capture(`create_db:${event}`, properties);
	});
}
