import { WorkerEntrypoint } from 'cloudflare:workers';
import DeleteDbWorkflow from './delete-workflow';
import DeleteStaleProjectsWorkflow from './delete-stale-workflow';
import { PosthogEventCapture } from './analytics';
import { closestRegion } from './closest-region';
import { parseTtlMsInput, isTtlMsInRange, clampTtlMs } from './ttl';
import { FreebuffClick, type ReportOutcome, clickObjectName, parseFreebuffClickId, workspaceObjectName } from './freebuff-click';
import { ProjectExpiry, type ProjectOutcome, toDeletionDate, withDeletionDate } from './project-expiry';
import { handleAgentApi, isAgentApiOpen } from './agent-api';

/** A workspace id without its `wksp_` prefix. */
const WORKSPACE_PATH_PATTERN = /^\/freebuff\/workspaces\/([a-z0-9]{1,64})$/;

/** The limit of `PROGRAMMATIC_RATE_LIMITER` in wrangler.jsonc, for the error message. */
const PROGRAMMATIC_LIMIT_PER_MINUTE = 5;

interface Env {
	INTEGRATION_TOKEN: string;
	DELETE_DB_WORKFLOW: Workflow;
	DELETE_STALE_WORKFLOW: Workflow;
	CREATE_DB_RATE_LIMITER: RateLimit;
	PROGRAMMATIC_RATE_LIMITER: RateLimit;
	MCP_RATE_LIMITER: RateLimit;
	AGENT_API_RATE_LIMITER: RateLimit;
	CREATE_DB_DATASET: AnalyticsEngineDataset;
	FREEBUFF_CLICK: DurableObjectNamespace<FreebuffClick>;
	PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry>;
	FREEBUFF_CONVERSION_API_KEY?: string;
	POSTHOG_API_KEY?: string;
	POSTHOG_API_HOST?: string;
	/** `on` opens the MCP endpoint and the `/v1` HTTP API. Anything else, or nothing, keeps them closed. */
	AGENT_API?: string;
}

export { DeleteDbWorkflow, DeleteStaleProjectsWorkflow, FreebuffClick, ProjectExpiry };

/**
 * The region of a create request for the data point. It is the caller's own
 * text, so anything that does not look like a region is stored as `other`.
 */
function regionLabel(region: unknown): string {
	return typeof region === 'string' && /^[a-z]{2}-[a-z]{4,10}-\d$/.test(region) ? region : 'other';
}

/**
 * Keeps a project's deletion time for the claim page. Never throws: a failure
 * costs that page the exact time and nothing else.
 */
async function storeDeletionTime(env: Env, projectID: unknown, deleteAt: number): Promise<void> {
	if (typeof projectID !== 'string' || !projectID) {
		return;
	}
	try {
		await env.PROJECT_EXPIRY.get(env.PROJECT_EXPIRY.idFromName(projectID)).store(deleteAt);
	} catch {
		console.error('Error storing the deletion time');
	}
}

export const handler = {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const analytics = new PosthogEventCapture(env);

		// --- Rate limiting
		const url = new URL(request.url);

		// Prefer Cloudflare IP, then common proxy headers; fallback keeps key stable
		const clientIP =
			request.headers.get('cf-connecting-ip') ||
			request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
			request.headers.get('x-real-ip') ||
			'unknown-ip';

		// --- MCP endpoint and versioned HTTP API, for agents that can't run npx ---
		// They have limits of their own, so they come before the general one.
		// Both create and list through the routes below, as the same caller.
		const callRoute = (path: string, body?: Record<string, unknown>) =>
			handler.fetch(
				new Request(new URL(path, url), {
					method: body ? 'POST' : 'GET',
					headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': clientIP },
					body: body && JSON.stringify(body),
				}),
				env,
				ctx,
			);
		const agentResponse = await handleAgentApi(request, {
			env,
			ctx,
			clientIP,
			location: request.cf as IncomingRequestCfProperties | undefined,
			userAgent: request.headers.get('user-agent'),
			createProject: (body) => callRoute('/create', body),
			listRegions: () => callRoute('/regions'),
		});
		if (agentResponse) {
			return agentResponse;
		}

		// Key by IP + route so /health doesn't burn the same budget as /create
		let success = true;

		try {
			const res = await env.CREATE_DB_RATE_LIMITER.limit({
				key: `${request.method}:${clientIP}:${url.pathname}`,
			});
			success = res.success;
		} catch (e) {
			// Keep it simple: don't block users if the limiter is unavailable.
			// Flip to `success = false` if you prefer fail-closed.
			console.error('Rate limiter error:', e);
			success = true;
		}

		if (!success) {
			return new Response(
				JSON.stringify({
					error: 'rate_limited',
					message: 'Rate limit exceeded. Please try again later.',
					path: url.pathname,
					ip: clientIP,
				}),
				{
					status: 429,
					headers: {
						'Content-Type': 'application/json',
					},
				},
			);
		}

		// --- Test endpoint for rate limit testing ---
		if (url.pathname === '/test' && request.method === 'GET') {
			return new Response(
				JSON.stringify({
					status: 'success',
					service: 'create-db-worker',
					timestamp: Date.now(),
					message: 'Rate limit test endpoint - if you see this, rate limiting passed',
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			);
		}

		// --- Health check route ---
		if (url.pathname === '/health' && request.method === 'GET') {
			return new Response(JSON.stringify({ status: 'ok', service: 'create-db', timestamp: Date.now() }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			});
		}

		// --- Get available regions ---
		if (url.pathname === '/regions' && request.method === 'GET') {
			const regionsResponse = await fetch('https://api.prisma.io/v1/regions/postgres', {
				headers: { Authorization: `Bearer ${env.INTEGRATION_TOKEN}` },
			});
			const regionsText = await regionsResponse.text();
			return new Response(regionsText, {
				status: regionsResponse.status,
				headers: { 'Content-Type': 'application/json' },
			});
		}

		// --- The region closest to the caller ---
		// The CLI asks this when no region is given. The place is the one
		// Cloudflare puts on the request; it is not stored or sent anywhere.
		if (url.pathname === '/regions/closest' && request.method === 'GET') {
			return Response.json({ region: closestRegion(request.cf as IncomingRequestCfProperties | undefined) }, { headers: { 'Cache-Control': 'no-store' } });
		}

		// --- Whether a workspace claimed a database from a Freebuff ad ---
		// Console asks this at checkout to apply the Freebuff discount. It runs
		// outside Cloudflare, so it cannot use a service binding. The answer is
		// only yes or no: never the project or the click id.
		const workspacePath = WORKSPACE_PATH_PATTERN.exec(url.pathname);
		if (workspacePath?.[1] && request.method === 'GET') {
			const clicks = env.FREEBUFF_CLICK;
			const projectID = await clicks.get(clicks.idFromName(workspaceObjectName(workspacePath[1]))).findProject();
			return Response.json({ freebuff: projectID !== null }, { headers: { 'Cache-Control': 'no-store' } });
		}

		// --- Analytics endpoint ---
		if (url.pathname === '/analytics' && request.method === 'POST') {
			type AnalyticsBody = { eventName?: string; properties?: Record<string, unknown> };

			let body: AnalyticsBody = {};

			try {
				body = await request.json();
			} catch {
				return new Response('Invalid JSON body', { status: 400 });
			}

			const { eventName, properties } = body;
			if (!eventName) {
				return new Response('Missing eventName in request body', { status: 400 });
			}

			if (!env.POSTHOG_API_HOST || !env.POSTHOG_API_KEY) {
				return new Response(null, { status: 204 });
			}

			ctx.waitUntil(analytics.capture(eventName, properties || {}));
			return new Response(JSON.stringify({ status: 'queued', event: eventName }), {
				status: 202,
				headers: { 'Content-Type': 'application/json' },
			});
		}

		// --- Create new project ---
		if (url.pathname === '/create' && request.method === 'POST') {
			type CreateDbBody = {
				region?: string;
				name?: string;
				analytics?: { eventName?: string; properties?: Record<string, unknown> };
				userAgent?: string;
				source?: 'programmatic' | 'cli' | 'mcp' | 'api';
				ttlMs?: unknown;
				freebuffClickId?: unknown;
			};

			let body: CreateDbBody = {};

			try {
				body = await request.json();
			} catch {
				return new Response('Invalid JSON body', { status: 400 });
			}

			const { region, name, analytics: analyticsData, userAgent, source, ttlMs } = body;
			// A malformed click id is dropped: it must never fail a database creation.
			const freebuffClickId = parseFreebuffClickId(body.freebuffClickId);
			const parsedTtlMs = parseTtlMsInput(ttlMs);

			if (ttlMs !== undefined && parsedTtlMs === undefined) {
				return new Response('Invalid ttlMs in request body', { status: 400 });
			}

			if (parsedTtlMs !== undefined && !isTtlMsInRange(parsedTtlMs)) {
				return new Response('Invalid ttlMs in request body', { status: 400 });
			}

			// Apply stricter rate limiting for programmatic requests
			if (source === 'programmatic') {
				const programmaticKey = `programmatic:${clientIP}`;
				try {
					const res = await env.PROGRAMMATIC_RATE_LIMITER.limit({
						key: programmaticKey,
					});

					if (!res.success) {
						return new Response(
							JSON.stringify({
								error: 'RATE_LIMIT_EXCEEDED',
								message: `Rate limit exceeded for programmatic database creation. You can create up to ${PROGRAMMATIC_LIMIT_PER_MINUTE} databases per minute. Please try again later.`,
								rateLimitInfo: {
									retryAfterMs: 60000, // Approximate - Cloudflare doesn't expose exact timing
									currentCount: PROGRAMMATIC_LIMIT_PER_MINUTE,
									maxRequests: PROGRAMMATIC_LIMIT_PER_MINUTE,
								},
							}),
							{
								status: 429,
								headers: {
									'Content-Type': 'application/json',
									'Retry-After': '60',
								},
							},
						);
					}
				} catch (e) {
					console.error('Programmatic rate limiter error:', e);
					// Fail closed for programmatic requests
					return new Response(
						JSON.stringify({
							error: 'rate_limiter_error',
							message: 'Rate limiter temporarily unavailable. Please try again later.',
						}),
						{
							status: 503,
							headers: { 'Content-Type': 'application/json' },
						},
					);
				}
			}
			if (!region || !name) {
				return new Response('Missing region or name in request body', { status: 400 });
			}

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
			});

			const prismaText = await prismaResponse.text();
			const upstreamDurationMs = Math.round(performance.now() - upstreamStartedAt);

			// The one deletion time of this database, on this worker's clock: the
			// delete workflow sleeps until it, the response returns it and the claim
			// page reads it. Rounded up to a whole second, so never before the
			// lifetime that was asked for is over.
			const deleteAt = Math.ceil((Date.now() + clampTtlMs(parsedTtlMs)) / 1000) * 1000;

			const backgroundTasks = async () => {
				try {
					const response = JSON.parse(prismaText);
					const projectID = response.data ? response.data.id : response.id;

					const workflowPromise = env.DELETE_DB_WORKFLOW.create({
						params: { projectID, ttlMs: parsedTtlMs, deleteAt },
					});

					const expiryPromise = prismaResponse.ok ? storeDeletionTime(env, projectID, deleteAt) : Promise.resolve();

					const analyticsPromise = env.CREATE_DB_DATASET.writeDataPoint({
						// Queries read these by position (blob1, double1, ...): only append.
						blobs: ['database_created', regionLabel(region)],
						doubles: [upstreamDurationMs, prismaResponse.status],
						indexes: ['create_db'],
					});

					const posthogPromise = analyticsData?.eventName
						? analytics
								.capture(analyticsData.eventName, {
									...analyticsData.properties,
									'upstream-duration-ms': upstreamDurationMs,
									'upstream-status-code': prismaResponse.status,
								})
								.catch((e) => console.error('Error sending PostHog analytics:', e))
						: Promise.resolve();

					await Promise.all([workflowPromise, expiryPromise, analyticsPromise, posthogPromise]);
				} catch (e) {
					console.error('Error in background tasks:', e);
				}
			};

			ctx.waitUntil(backgroundTasks());

			// Only for a database created from a Freebuff ad: store the click id
			// before answering, so a claim always finds it, and the project under
			// the click id, so Freebuff's claim button does. A failure here must not
			// fail the creation.
			if (freebuffClickId) {
				try {
					const created = JSON.parse(prismaText);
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

			// Clients that do not know `deletionDate` ignore it; nothing else in the
			// Management API's answer changes.
			return new Response(prismaResponse.ok ? withDeletionDate(prismaText, deleteAt) : prismaText, {
				status: prismaResponse.status,
				headers: { 'Content-Type': 'application/json' },
			});
		}

		// --- Fallback: Method not allowed ---
		return new Response('Method Not Allowed', { status: 405 });
	},

	async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		console.log('Scheduled event triggered:', controller.cron);
		ctx.waitUntil(env.DELETE_STALE_WORKFLOW.create({ params: {} }));
	},
} satisfies ExportedHandler<Env>;

export default class CreateDbWorker extends WorkerEntrypoint<Env> {
	fetch(request: Request): Promise<Response> {
		return handler.fetch(request, this.env, this.ctx);
	}

	scheduled(controller: ScheduledController): Promise<void> {
		return handler.scheduled(controller, this.env, this.ctx);
	}

	/**
	 * Answers a request that came to `/mcp` or `/v1` on create-db.prisma.io, or
	 * null while those are closed. The claim worker serves that address and calls
	 * this through its service binding. It passes the caller's address and place
	 * as arguments, since a header with them could come from anyone.
	 */
	async agentApi(
		call: { method: string; path: string; headers: Record<string, string>; body: string | null },
		caller: { ip: string | null; latitude?: string; longitude?: string },
	): Promise<Response | null> {
		if (!isAgentApiOpen(this.env, call.path)) {
			return null;
		}
		const headers = new Headers(call.headers);
		headers.set('cf-connecting-ip', caller.ip ?? 'unknown-ip');
		const { latitude, longitude } = caller;
		const request = new Request(new URL(call.path, 'https://create-db.prisma.io'), {
			method: call.method,
			headers,
			body: call.body,
			cf: { latitude, longitude },
		});
		return handler.fetch(request, this.env, this.ctx);
	}

	/**
	 * Reports the claim of a project to Freebuff when the project came from a
	 * Freebuff ad. The claim worker calls this through its service binding; it
	 * is not reachable over HTTP.
	 */
	reportFreebuffClaim(projectID: string): Promise<ReportOutcome> {
		return this.env.FREEBUFF_CLICK.get(this.env.FREEBUFF_CLICK.idFromName(projectID)).reportClaim(projectID);
	}

	/**
	 * Remembers that this workspace claimed this project, once Freebuff confirms
	 * that the project came from its ad. The claim worker calls this after a claim.
	 */
	async linkFreebuffWorkspace(projectID: string, workspaceId: string): Promise<void> {
		if (!workspaceId) {
			return;
		}
		const clicks = this.env.FREEBUFF_CLICK;
		await clicks.get(clicks.idFromName(projectID)).linkWorkspace(projectID, workspaceId);
	}

	/**
	 * Reports the first payment of a workspace to Freebuff, when it claimed a
	 * database from a Freebuff ad less than 30 days after the click. Console's
	 * Worker calls this through its service binding for every first payment. A
	 * payment made before the workspace is linked is not reported.
	 */
	async reportFreebuffSubscription(workspaceId: string, paidAt: string): Promise<ReportOutcome> {
		const clicks = this.env.FREEBUFF_CLICK;
		const projectID = await clicks.get(clicks.idFromName(workspaceObjectName(workspaceId))).findProject();
		if (!projectID) {
			return 'no-click';
		}
		return clicks.get(clicks.idFromName(projectID)).reportSubscription(projectID, paidAt);
	}

	/**
	 * The project created from a Freebuff ad click, or null when there is none or
	 * its database has expired. Like `reportFreebuffClaim`, only the claim worker
	 * can call this.
	 */
	async findFreebuffProject(clickId: string): Promise<string | null> {
		const parsed = parseFreebuffClickId(clickId);
		if (!parsed) {
			return null;
		}
		return this.env.FREEBUFF_CLICK.get(this.env.FREEBUFF_CLICK.idFromName(clickObjectName(parsed))).findProject();
	}

	/**
	 * When an unclaimed project is deleted, as ISO 8601 UTC: the time its delete
	 * workflow sleeps until. Null when there is no record: the project was
	 * created before records were kept, or the time has passed. It does not say
	 * whether the project was claimed since. The claim worker calls this through
	 * its service binding.
	 */
	async getDeletionDate(projectID: string): Promise<string | null> {
		if (typeof projectID !== 'string' || !projectID) {
			return null;
		}
		const expiry = this.env.PROJECT_EXPIRY;
		const deleteAt = await expiry.get(expiry.idFromName(projectID)).read();
		return deleteAt === null || deleteAt <= Date.now() ? null : toDeletionDate(deleteAt);
	}

	/**
	 * Remembers that a project was claimed, so its claim link can say so. The
	 * claim worker calls this once the transfer has worked, or when it finds the
	 * project in the signed-in user's account.
	 */
	async recordClaim(projectID: string): Promise<void> {
		if (typeof projectID !== 'string' || !projectID) {
			return;
		}
		const expiry = this.env.PROJECT_EXPIRY;
		await expiry.get(expiry.idFromName(projectID)).storeOutcome('claimed');
	}

	/**
	 * Whether a project was claimed or deleted. Null when neither is recorded:
	 * it is still unclaimed, it left create-db before outcomes were kept or more
	 * than 90 days ago, or the id is wrong. Like `getDeletionDate`, only the
	 * claim worker can call this.
	 */
	async getProjectOutcome(projectID: string): Promise<ProjectOutcome | null> {
		if (typeof projectID !== 'string' || !projectID) {
			return null;
		}
		const expiry = this.env.PROJECT_EXPIRY;
		return expiry.get(expiry.idFromName(projectID)).readOutcome();
	}
}
