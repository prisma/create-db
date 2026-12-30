import { readRequestBody } from '@modelcontextprotocol/server';
import type * as z from 'zod';
import { callerKey } from '../agent-api/create';
import { confirmWithCode, requestKeep } from './actions';
import { goesOn, type KeepContext } from './background';
import { errorStatus, keepError, type KeepError } from './contract';
import { confirmFields, requestFields } from './input';
import { agentSignup } from './offer';

type HttpContext = KeepContext & { clientIP: string };

const MAX_BODY_BYTES = 8 * 1024;

/** The answers are about one project and its account, so nothing may cache them. */
const HEADERS = { 'Cache-Control': 'no-store' };

function failure(error: KeepError, status = errorStatus(error), headers: Record<string, string> = {}): Response {
	const { retryAfterSeconds } = error;
	return Response.json(error, {
		status,
		headers: { ...HEADERS, ...headers, ...(retryAfterSeconds !== undefined && { 'Retry-After': String(retryAfterSeconds) }) },
	});
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The fields of a call that may go on, or the answer to one that may not. */
async function readCall<T>(request: Request, { env, clientIP }: HttpContext, fields: z.ZodType<T>, isOpen: boolean): Promise<T | Response> {
	if (request.method !== 'POST') {
		return failure(keepError('invalid_request'), 405, { Allow: 'POST' });
	}
	// A web page can only send this type after a CORS preflight, which gets a 405.
	if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
		return failure(keepError('invalid_request'), 415);
	}
	const body = await readRequestBody(request, MAX_BODY_BYTES);
	if (body.tooLarge) {
		return failure(keepError('invalid_request'), 413);
	}
	const call = fields.safeParse(parseJson(body.text));
	if (!call.success) {
		return failure(keepError('invalid_request'));
	}
	if (!isOpen) {
		return failure(keepError('not_available'));
	}
	try {
		const { success } = await env.KEEP_RATE_LIMITER.limit({ key: callerKey(clientIP) });
		return success ? call.data : failure(keepError('rate_limited'));
	} catch {
		// Without an answer from the limiter, send and check nothing.
		console.error('[keep] no answer from the rate limiter');
		return failure(keepError('service_unreachable'));
	}
}

/** What the platform counts as one caller: an IPv4 address, or the /48 network of an IPv6 address. */
function platformCaller(clientIP: string): string {
	const caller = callerKey(clientIP, 48);
	return /^(\d{1,3}(\.\d{1,3}){3}|[\da-f]{1,4}(:[\da-f]{1,4}){2}::\/48)$/.test(caller) ? caller : 'unknown';
}

async function handleRequest(request: Request, context: HttpContext): Promise<Response> {
	const isOpen = ['quiet', 'test', 'on'].includes(agentSignup(context.env));
	const call = await readCall(request, context, requestFields, isOpen);
	if (call instanceof Response) {
		return call;
	}
	const result = await requestKeep(context, { ...call, caller: platformCaller(context.clientIP) });
	return result.success ? Response.json(result, { status: 202, headers: HEADERS }) : failure(result);
}

/** Works with every value of the switch but `closed`, so that a code somebody already has is not lost. */
async function handleConfirm(request: Request, context: HttpContext): Promise<Response> {
	const call = await readCall(request, context, confirmFields, agentSignup(context.env) !== 'closed');
	if (call instanceof Response) {
		return call;
	}
	const result = await confirmWithCode(context, call);
	return result.success ? Response.json(result, { headers: HEADERS }) : failure(result);
}

const HANDLERS = new Map([
	['/keep/request', handleRequest],
	['/keep/confirm', handleConfirm],
]);

/**
 * The calls behind `create-db claim <projectId>`: with `--email` it asks for a
 * code, with `--code` it finishes. Null when the request is for another route.
 */
export async function handleKeep(request: Request, context: HttpContext): Promise<Response | null> {
	const handle = HANDLERS.get(new URL(request.url).pathname);
	if (!handle) {
		return null;
	}
	const answer = handle(request, context).catch(() => {
		console.error('[keep] a call failed');
		return failure(keepError('service_unreachable'));
	});
	return goesOn(context, answer);
}
