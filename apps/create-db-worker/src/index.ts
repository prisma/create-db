import { WorkerEntrypoint } from 'cloudflare:workers';
import DeleteDbWorkflow from './delete-workflow';
import DeleteStaleProjectsWorkflow from './delete-stale-workflow';
import { PosthogEventCapture } from './analytics';
import { parseTtlMsInput, isTtlMsInRange, clampTtlMs } from './ttl';
import { FreebuffClick, type ReportOutcome, clickObjectName, parseFreebuffClickId, workspaceObjectName } from './freebuff-click';

/** A workspace id without its `wksp_` prefix. */
const WORKSPACE_PATH_PATTERN = /^\/freebuff\/workspaces\/([a-z0-9]{1,64})$/;

interface Env {
	INTEGRATION_TOKEN: string;
	DELETE_DB_WORKFLOW: Workflow;
	DELETE_STALE_WORKFLOW: Workflow;
	CREATE_DB_RATE_LIMITER: RateLimit;
	PROGRAMMATIC_RATE_LIMITER: RateLimit;
	CREATE_DB_DATASET: AnalyticsEngineDataset;
	FREEBUFF_CLICK: DurableObjectNamespace<FreebuffClick>;
	FREEBUFF_CONVERSION_API_KEY?: string;
	POSTHOG_API_KEY?: string;
	POSTHOG_API_HOST?: string;
}

export { DeleteDbWorkflow, DeleteStaleProjectsWorkflow, FreebuffClick };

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
				source?: 'programmatic' | 'cli';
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
								message: 'Rate limit exceeded for programmatic database creation. You can create up to 1 database per minute. Please try again later.',
								rateLimitInfo: {
									retryAfterMs: 60000, // Approximate - Cloudflare doesn't expose exact timing
									currentCount: 1,
									maxRequests: 1,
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

			const backgroundTasks = async () => {
				try {
					const response = JSON.parse(prismaText);
					const projectID = response.data ? response.data.id : response.id;

					const workflowPromise = env.DELETE_DB_WORKFLOW.create({
						params: { projectID, ttlMs: parsedTtlMs },
					});

					const analyticsPromise = env.CREATE_DB_DATASET.writeDataPoint({
						blobs: ['database_created'],
						indexes: ['create_db'],
					});

					const posthogPromise = analyticsData?.eventName
						? analytics
								.capture(analyticsData.eventName, analyticsData.properties || {})
								.catch((e) => console.error('Error sending PostHog analytics:', e))
						: Promise.resolve();

					await Promise.all([workflowPromise, analyticsPromise, posthogPromise]);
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
						const expiresAt = Date.now() + clampTtlMs(parsedTtlMs);
						await Promise.all([
							clicks.get(clicks.idFromName(projectID)).store(freebuffClickId, expiresAt),
							clicks.get(clicks.idFromName(clickObjectName(freebuffClickId))).linkProject(projectID, expiresAt),
						]);
					}
				} catch {
					console.error('Error storing the Freebuff click id');
				}
			}

			return new Response(prismaText, {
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
	 * Reports the claim of a project to Freebuff when the project came from a
	 * Freebuff ad. The claim worker calls this through its service binding; it
	 * is not reachable over HTTP.
	 */
	reportFreebuffClaim(projectID: string): Promise<ReportOutcome> {
		return this.env.FREEBUFF_CLICK.get(this.env.FREEBUFF_CLICK.idFromName(projectID)).reportClaim(projectID);
	}

	/**
	 * Remembers that this workspace claimed this project, when the project came
	 * from a Freebuff ad. The claim worker calls this after a claim.
	 */
	async linkFreebuffWorkspace(projectID: string, workspaceId: string): Promise<boolean> {
		const clicks = this.env.FREEBUFF_CLICK;
		if (!workspaceId || !(await clicks.get(clicks.idFromName(projectID)).hasClick())) {
			return false;
		}
		await clicks.get(clicks.idFromName(workspaceObjectName(workspaceId))).linkProject(projectID);
		return true;
	}

	/**
	 * Reports the first payment of a workspace to Freebuff, when it claimed a
	 * database from a Freebuff ad less than 30 days after the click. Console's
	 * Worker calls this through its service binding for every first payment.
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
}
