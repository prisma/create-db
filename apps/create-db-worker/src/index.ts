import { WorkerEntrypoint } from 'cloudflare:workers';
import DeleteDbWorkflow from './delete-workflow';
import DeleteStaleProjectsWorkflow from './delete-stale-workflow';
import { PosthogEventCapture } from './analytics';
import { closestRegion } from './closest-region';
import { parseTtlMsInput, isTtlMsInRange } from './ttl';
import { FreebuffClick, type ReportOutcome, clickObjectName, parseFreebuffClickId, workspaceObjectName } from './freebuff-click';
import { ProjectExpiry, type ProjectOutcome, projectRecord, toDeletionDate } from './project-expiry';
import { handleAgentApi, isAgentApiOpen } from './agent-api';
import { handleKeep } from './keep';
import { confirmKeepLink, declineKeepLink, readKeepLink } from './keep/actions';
import { goesOn } from './keep/background';
import type { KeepState, KeepView } from './keep/contract';
import { type AnalyticsEvent, createAnswer, createProject, finishCreate, openRecord, storeFreebuffClick } from './create-project';
import { type Answer, IdempotentCreate, errorAnswer, idempotencyObjectName, parseIdempotencyKey } from './idempotent-create';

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
	KEEP_RATE_LIMITER: RateLimit;
	CREATE_DB_DATASET: AnalyticsEngineDataset;
	FREEBUFF_CLICK: DurableObjectNamespace<FreebuffClick>;
	PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry>;
	IDEMPOTENT_CREATE: DurableObjectNamespace<IdempotentCreate>;
	FREEBUFF_CONVERSION_API_KEY?: string;
	POSTHOG_API_KEY?: string;
	POSTHOG_API_HOST?: string;
	/** `on` opens the MCP endpoint and the `/v1` HTTP API. Anything else, or nothing, keeps them closed. */
	AGENT_API?: string;
	/** `off`, `quiet`, `test`, `on` or `closed`: how far keeping a database by email is switched on. Anything else, or nothing, is `off`. */
	AGENT_SIGNUP?: string;
	/** The platform that the calls for `AGENT_SIGNUP` go to. Default: `https://api.prisma.io`. */
	PLATFORM_API_URL?: string;
}

export { DeleteDbWorkflow, DeleteStaleProjectsWorkflow, FreebuffClick, ProjectExpiry, IdempotentCreate };

/** Applies the stricter limit for databases created from code. Returns the refusal, or null when the create may go on. */
async function limitProgrammaticCreate(env: Env, clientIP: string): Promise<Answer | null> {
	try {
		const res = await env.PROGRAMMATIC_RATE_LIMITER.limit({
			key: `programmatic:${clientIP}`,
		});

		if (res.success) {
			return null;
		}
		return {
			status: 429,
			headers: {
				'Content-Type': 'application/json',
				'Retry-After': '60',
			},
			body: JSON.stringify({
				error: 'RATE_LIMIT_EXCEEDED',
				message: `Rate limit exceeded for programmatic database creation. You can create up to ${PROGRAMMATIC_LIMIT_PER_MINUTE} databases per minute. Please try again later.`,
				rateLimitInfo: {
					retryAfterMs: 60000, // Approximate - Cloudflare doesn't expose exact timing
					currentCount: PROGRAMMATIC_LIMIT_PER_MINUTE,
					maxRequests: PROGRAMMATIC_LIMIT_PER_MINUTE,
				},
			}),
		};
	} catch (e) {
		console.error('Programmatic rate limiter error:', e);
		// Fail closed for programmatic requests
		return errorAnswer(503, 'rate_limiter_error', 'Rate limiter temporarily unavailable. Please try again later.');
	}
}

function toResponse({ status, headers, body }: Answer): Response {
	return new Response(body, { status, headers });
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

		// --- Keeping a database with an emailed code ---
		// It has a limit of its own as well.
		const keepResponse = await handleKeep(request, { env, ctx, clientIP });
		if (keepResponse) {
			return keepResponse;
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
			// The CLI sends an Idempotency-Key only when `idempotencyKeys` is true, so
			// taking it out turns safe retries off without a CLI release.
			return new Response(JSON.stringify({ status: 'ok', service: 'create-db', timestamp: Date.now(), idempotencyKeys: true }), {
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
				analytics?: AnalyticsEvent;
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

			const limitCreate = async () => (source === 'programmatic' ? limitProgrammaticCreate(env, clientIP) : null);

			// A client that may repeat this request sends a key with it, so that the
			// repeat gets the same database.
			const keyHeader = request.headers.get('Idempotency-Key');
			if (keyHeader !== null) {
				const key = parseIdempotencyKey(keyHeader);
				if (!key) {
					return toResponse(
						errorAnswer(
							400,
							'invalid_idempotency_key',
							'Idempotency-Key must be a random version 4 UUID, for example the output of uuidgen. UUIDs copied from documentation are refused.',
						),
					);
				}
				if (!region || !name) {
					return new Response('Missing region or name in request body', { status: 400 });
				}

				try {
					const creates = env.IDEMPOTENT_CREATE;
					// The object decides whether this call creates a database, so it asks
					// back for the limit: a repeat does not count, a new key always does.
					// The limit is counted here because it is kept per Cloudflare location.
					const answer = creates
						.get(creates.idFromName(await idempotencyObjectName(key)))
						.create({ region, name, userAgent, source, ttlMs: parsedTtlMs, analytics: analyticsData, freebuffClickId }, limitCreate);
					// The create goes on when the client disconnects.
					ctx.waitUntil(answer.catch(() => {}));
					return toResponse(await answer);
				} catch {
					// Creating without the object could make a second database.
					console.error('Error reaching the idempotent create');
					return toResponse(
						errorAnswer(503, 'idempotency_unavailable', 'The request could not be completed. Repeat it with the same Idempotency-Key.', 2),
					);
				}
			}

			// Apply stricter rate limiting for programmatic requests
			const refusal = await limitCreate();
			if (refusal) {
				return toResponse(refusal);
			}
			if (!region || !name) {
				return new Response('Missing region or name in request body', { status: 400 });
			}

			const created = await createProject(env, { region, name, userAgent, ttlMs: parsedTtlMs });
			const recorded = openRecord(env, created);
			ctx.waitUntil(Promise.all([recorded, finishCreate(env, created, { region, ttlMs: parsedTtlMs, analytics: analyticsData })]));

			// Before answering, so that a claim always finds the click id.
			if (freebuffClickId) {
				await storeFreebuffClick(env, freebuffClickId, created);
			}

			// Clients that do not know `deletionDate` and `agentOffer` ignore them;
			// nothing else in the Management API's answer changes.
			return new Response(await createAnswer(env, created, { source, recorded }), {
				status: created.status,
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
	 * When an unclaimed project is deleted, as ISO 8601 UTC. Null when there is
	 * no record: the project was created before records were kept, or the time has
	 * passed. It does not say whether the project was claimed since. The claim
	 * worker calls this through its service binding.
	 */
	async getDeletionDate(projectID: string): Promise<string | null> {
		if (typeof projectID !== 'string' || !projectID) {
			return null;
		}
		const deleteAt = await projectRecord(this.env.PROJECT_EXPIRY, projectID).read();
		// While a deployment rolls out, the record may still run the older code, which also returns a time that has passed.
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
		await projectRecord(this.env.PROJECT_EXPIRY, projectID).storeOutcome('claimed');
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
		return projectRecord(this.env.PROJECT_EXPIRY, projectID).readOutcome();
	}

	/**
	 * When the claim link of a project stops working, as ISO 8601 UTC. Null while
	 * the link works as long as the database lives, which is so until somebody
	 * asks to keep it by email. Throws when the record does not answer, so the
	 * claim worker can tell that from a link without an end.
	 */
	async getClaimLinkEnd(projectID: string): Promise<string | null> {
		if (typeof projectID !== 'string' || !projectID) {
			return null;
		}
		const endsAt = await projectRecord(this.env.PROJECT_EXPIRY, projectID).readClaimLinkEnd();
		return endsAt === null ? null : toDeletionDate(endsAt);
	}

	/**
	 * What the page behind the button in the email shows. It changes nothing.
	 * Only the claim worker, which serves the page, can call this and the two
	 * methods below.
	 */
	readKeepLink(token: string): Promise<KeepView> {
		return readKeepLink({ env: this.env, ctx: this.ctx }, token);
	}

	/** The button "Keep my database": makes the account and moves the database there. */
	confirmKeepLink(token: string): Promise<KeepState> {
		const context = { env: this.env, ctx: this.ctx };
		return goesOn(context, confirmKeepLink(context, token));
	}

	/** The button "This wasn't me". */
	declineKeepLink(token: string): Promise<KeepState> {
		const context = { env: this.env, ctx: this.ctx };
		return goesOn(context, declineKeepLink(context, token));
	}
}
