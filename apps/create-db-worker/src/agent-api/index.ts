import { invalidRequest, serviceUnreachable, type FailedCreate } from './contract';
import { availableRegions, createDatabase, type AgentApiContext, type CreateInput } from './create';
import { handleMcp } from './mcp';

const MAX_BODY_BYTES = 64 * 1024;

const HTTP_STATUS: Record<FailedCreate['error'], number> = {
	invalid_request: 400,
	invalid_region: 400,
	invalid_ttl: 400,
	rate_limited: 429,
	service_unreachable: 503,
	api_error: 502,
	no_connection_string: 502,
};

/** The public paths. The claim worker passes these on from create-db.prisma.io. */
const PATHS = ['/mcp', '/v1/databases', '/v1/regions'];

/** Whether a request for this path gets an answer: a known path, while `AGENT_API` is `on`. */
export function isAgentApiOpen(env: { AGENT_API?: string }, path: string): boolean {
	return env.AGENT_API === 'on' && PATHS.includes(path);
}

/** The answers hold credentials, so nothing may cache them. */
const HEADERS = { 'Cache-Control': 'no-store' };

function failure(error: FailedCreate, status = HTTP_STATUS[error.error]): Response {
	return Response.json(error, {
		status,
		headers: error.retryAfterSeconds ? { ...HEADERS, 'Retry-After': String(error.retryAfterSeconds) } : HEADERS,
	});
}

function methodNotAllowed(allow: string): Response {
	const response = failure(invalidRequest(`Use ${allow}.`), 405);
	response.headers.set('Allow', allow);
	return response;
}

/** An empty body means all defaults. */
async function readInput(request: Request): Promise<{ input: CreateInput } | { error: string }> {
	const body = await request.text();
	if (body.length > MAX_BODY_BYTES) {
		return { error: 'The request body is too large.' };
	}
	if (!body.trim()) {
		return { input: {} };
	}
	try {
		const input: unknown = JSON.parse(body);
		if (input && typeof input === 'object' && !Array.isArray(input)) {
			return { input };
		}
	} catch {
		// Reported below.
	}
	return { error: 'The request body is not a JSON object.' };
}

async function handleDatabases(request: Request, context: AgentApiContext): Promise<Response> {
	if (request.method !== 'POST') {
		return methodNotAllowed('POST');
	}
	// A web page can only send this type after a CORS preflight, which gets a 405.
	if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
		return failure(invalidRequest('Send the header Content-Type: application/json.'), 415);
	}
	const read = await readInput(request);
	if ('error' in read) {
		return failure(invalidRequest(read.error));
	}
	const result = await createDatabase(context, 'api', read.input);
	return result.success ? Response.json(result, { status: 201, headers: HEADERS }) : failure(result);
}

async function handleRegions(request: Request, context: AgentApiContext): Promise<Response> {
	if (request.method !== 'GET') {
		return methodNotAllowed('GET');
	}
	const regions = await availableRegions(context);
	return regions ? Response.json({ regions }) : failure(serviceUnreachable());
}

/**
 * The routes for agents that cannot run `npx create-db`: an MCP endpoint and a
 * versioned HTTP API. Null when the request is for another route, or while
 * `AGENT_API` is not `on`: the worker then answers as if they did not exist.
 */
export async function handleAgentApi(request: Request, context: AgentApiContext): Promise<Response | null> {
	const path = new URL(request.url).pathname;
	if (!isAgentApiOpen(context.env, path)) {
		return null;
	}
	switch (path) {
		case '/mcp':
			return handleMcp(request, context);
		case '/v1/databases':
			return handleDatabases(request, context);
		case '/v1/regions':
			return handleRegions(request, context);
		default:
			return null;
	}
}
