import { PosthogEventCapture } from '../analytics';
import { closestRegion } from '../closest-region';
import { clampTtlMs } from '../ttl';
import {
	apiError,
	FALLBACK_REGION,
	invalidRegion,
	invalidRequest,
	invalidTtl,
	noConnectionString,
	parseTtl,
	rateLimited,
	REGION_IDS,
	serviceUnreachable,
	unclearAnswer,
	withGuidance,
	type FailedCreate,
} from './contract';

/** Which door a create came through. It is recorded with the database and on its claim link. */
export type Channel = 'mcp' | 'api';

export type AgentApiEnv = {
	/** The MCP endpoint and `/v1` answer only while this is `on`. */
	AGENT_API?: string;
	/** Requests of any kind. The two below count creates. */
	AGENT_API_RATE_LIMITER: RateLimit;
	MCP_RATE_LIMITER: RateLimit;
	PROGRAMMATIC_RATE_LIMITER: RateLimit;
	POSTHOG_API_KEY?: string;
	POSTHOG_API_HOST?: string;
};

export type AgentApiContext = {
	env: AgentApiEnv;
	ctx: ExecutionContext;
	clientIP: string;
	/** Where Cloudflare places the caller, to pick the nearest region. */
	location: { latitude?: unknown; longitude?: unknown } | undefined;
	/** The `User-Agent` of the caller, to see which agents use this. */
	userAgent: string | null;
	/** Runs this worker's own `POST /create`, so limits, deletion and records stay in one place. */
	createProject: (body: Record<string, unknown>) => Promise<Response>;
	/** Runs this worker's own `GET /regions`. */
	listRegions: () => Promise<Response>;
};

export type CreateInput = { region?: unknown; ttl?: unknown; name?: unknown };

type Endpoint = { connectionString?: unknown } | null | undefined;
type Project = {
	id?: unknown;
	database?: {
		name?: unknown;
		region?: { id?: unknown } | null;
		connections?: Array<{ endpoints?: { direct?: Endpoint; pooled?: Endpoint } | null } | null>;
	} | null;
};

/** What `POST /create` answers: a project, or an error of the Prisma API or of this worker. */
type CreateAnswer = Project & { data?: Project; error?: { message?: unknown } | string; message?: unknown; deletionDate?: unknown };

const CLAIM_PAGE = 'https://create-db.prisma.io/claim';
export const RATE_LIMIT_PERIOD_SECONDS = 60;
const MAX_NAME_LENGTH = 100;

function text(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}

function claimUrl(projectId: string, channel: Channel): string {
	const url = new URL(CLAIM_PAGE);
	url.searchParams.set('projectID', projectId);
	url.searchParams.set('utm_source', 'create-db');
	url.searchParams.set('utm_medium', channel);
	return url.toString();
}

/**
 * What the limit counts as one caller: an IPv4 address, or the /64 network of an
 * IPv6 address, because one connection usually has a whole /64 to pick from.
 * With 48, it is the larger network that one home connection can have.
 */
export function callerKey(ip: string, prefixLength: 64 | 48 = 64): string {
	const address = ip.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
	if (!address.includes(':')) {
		return address;
	}
	const [head = '', tail] = address.split('::');
	const groups = head ? head.split(':') : [];
	if (tail !== undefined) {
		const last = tail ? tail.split(':') : [];
		groups.push(...Array<string>(Math.max(0, 8 - groups.length - last.length)).fill('0'), ...last);
	}
	return `${groups
		.slice(0, prefixLength / 16)
		.map((group) => group.replace(/^0+(?=.)/, ''))
		.join(':')}::/${prefixLength}`;
}

/** The product name of a `User-Agent`, such as `claude-code`, or `other`. */
function clientLabel(userAgent: string | null): string {
	return /^[A-Za-z][\w.-]{0,39}/.exec(userAgent ?? '')?.[0].toLowerCase() ?? 'other';
}

function serviceMessage(body: CreateAnswer | null, status: number): string {
	const nested = typeof body?.error === 'object' ? text(body.error?.message) : undefined;
	return nested ?? text(body?.message) ?? `Unexpected response from create service (HTTP ${status}).`;
}

/**
 * One create per call counts against the caller's address. A session or client
 * id cannot carry the limit: this server has no accounts, so a client gets a
 * new id by asking for one. MCP has a limiter of its own because hosted agents
 * reach it from the few addresses of their provider.
 */
async function isAllowed({ env, clientIP }: AgentApiContext, channel: Channel): Promise<boolean> {
	const limiter = channel === 'mcp' ? env.MCP_RATE_LIMITER : env.PROGRAMMATIC_RATE_LIMITER;
	return (await limiter.limit({ key: `${channel}:${callerKey(clientIP)}` })).success;
}

/** Creates a temporary database and returns what `npx create-db --json` prints for it. Never throws. */
export async function createDatabase(
	context: AgentApiContext,
	channel: Channel,
	input: CreateInput,
): Promise<ReturnType<typeof withGuidance> | FailedCreate> {
	for (const field of ['region', 'ttl', 'name'] as const) {
		if (input[field] !== undefined && typeof input[field] !== 'string') {
			return invalidRequest(`${field} must be a string.`);
		}
	}
	const region = (input.region as string | undefined) ?? closestRegion(context.location) ?? FALLBACK_REGION;
	if (!(REGION_IDS as readonly string[]).includes(region)) {
		return invalidRegion();
	}
	const ttlMs = input.ttl === undefined ? undefined : parseTtl(input.ttl as string);
	if (input.ttl !== undefined && ttlMs === undefined) {
		return invalidTtl();
	}
	const name = (input.name as string | undefined)?.trim() ?? new Date().toISOString();
	if (!name || name.length > MAX_NAME_LENGTH || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) {
		return invalidRequest(`name must have 1 to ${MAX_NAME_LENGTH} characters, without line breaks or control characters.`);
	}

	const analytics = new PosthogEventCapture(context.env);
	const record = (event: string, properties: Record<string, unknown>) =>
		context.ctx.waitUntil(
			analytics
				.capture(event, { ...properties, region, source: channel, utm_source: 'create-db', client: clientLabel(context.userAgent) })
				.catch(() => {}),
		);
	const fail = (failure: FailedCreate, type: string) => {
		record('create_db:database_creation_failed', { 'error-type': type, 'status-code': failure.status });
		return failure;
	};

	try {
		if (!(await isAllowed(context, channel))) {
			return fail(rateLimited(RATE_LIMIT_PERIOD_SECONDS), 'rate_limit');
		}
	} catch {
		// Without an answer from the limiter, create nothing.
		console.error('Agent API rate limiter error');
		return fail(serviceUnreachable(), 'rate_limiter_error');
	}

	const startedAt = performance.now();
	let response: Response;
	let body: CreateAnswer | null;
	try {
		response = await context.createProject({ region, name, ttlMs, source: channel, userAgent: `create-db-${channel}` });
		body = await response.json<CreateAnswer>().catch(() => null);
	} catch {
		return fail(serviceUnreachable(), 'unreachable');
	}
	if (response.status === 429) {
		return fail(rateLimited(RATE_LIMIT_PERIOD_SECONDS), 'rate_limit');
	}

	const project = body?.data ?? body;
	const projectId = text(project?.id);
	if (!response.ok) {
		return fail(apiError(serviceMessage(body, response.status), response.status), 'api_error');
	}
	if (!projectId) {
		return fail(unclearAnswer(response.status), 'api_error');
	}

	const lifetimeMs = clampTtlMs(ttlMs);
	const created = {
		claimUrl: claimUrl(projectId, channel),
		deletionDate: text(body?.deletionDate) ?? new Date(Date.now() + lifetimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
		projectId,
	};
	record('create_db:database_created', { 'project-id': projectId, 'create-duration-ms': Math.round(performance.now() - startedAt) });

	const endpoints = (project?.database?.connections ?? []).map((connection) => connection?.endpoints);
	const direct = endpoints.map((endpoint) => text(endpoint?.direct?.connectionString)).find(Boolean);
	const pooled = endpoints.map((endpoint) => text(endpoint?.pooled?.connectionString)).find(Boolean);
	const connectionString = direct ?? pooled;
	if (!connectionString) {
		return noConnectionString(created);
	}

	return withGuidance(
		{
			success: true,
			connectionString,
			...(direct && pooled && pooled !== direct ? { pooledConnectionString: pooled } : {}),
			claimUrl: created.claimUrl,
			deletionDate: created.deletionDate,
			region: text(project?.database?.region?.id) ?? region,
			name: text(project?.database?.name) ?? name,
			projectId,
		},
		lifetimeMs,
	);
}

/** The regions a database can be created in now. Null when the service does not answer. */
export async function availableRegions(context: AgentApiContext): Promise<Array<{ id: string; name: string }> | null> {
	try {
		const response = await context.listRegions();
		if (!response.ok) {
			return null;
		}
		const body = await response.json<{ data?: unknown }>();
		const regions = (Array.isArray(body) ? body : body.data) as Array<{ id?: unknown; name?: unknown; status?: unknown }>;
		return regions
			.filter((region) => region.status === 'available' && (REGION_IDS as readonly unknown[]).includes(region.id))
			.map((region) => ({ id: region.id as string, name: text(region.name) ?? (region.id as string) }));
	} catch {
		return null;
	}
}
