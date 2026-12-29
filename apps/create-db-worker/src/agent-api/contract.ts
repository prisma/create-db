/**
 * The JSON an agent gets from the MCP tool and from `POST /v1/databases`: the
 * same fields, texts and error codes as `npx create-db --json`, so an agent
 * that knows one knows the others.
 *
 * The worker does not bundle the CLI, so the texts are repeated here.
 * `packages/create-db/__tests__/agent-api-contract.test.ts` fails when the two
 * differ. Keep this file free of `cloudflare:` imports, so that test can load it.
 */

export const REGION_IDS = ['ap-southeast-1', 'ap-northeast-1', 'eu-central-1', 'eu-west-3', 'us-east-1', 'us-west-1'] as const;

/** Used when no region is given and Cloudflare does not know where the caller is. */
export const FALLBACK_REGION = 'us-east-1';

export const TTL_VALUES_TEXT = '30m, or 1h-72h';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** `30m`, or whole hours from `1h` to `72h`, in milliseconds. Undefined for anything else. */
export function parseTtl(value: string): number | undefined {
	const normalized = value.trim().toLowerCase();
	if (normalized === '30m') {
		return 30 * MINUTE_MS;
	}
	const hours = /^([1-9]|[1-6]\d|7[0-2])h$/.exec(normalized)?.[1];
	return hours === undefined ? undefined : Number(hours) * HOUR_MS;
}

export type CreatedDatabase = {
	success: true;
	connectionString: string;
	/** For the app at runtime. `connectionString` is then the direct one. */
	pooledConnectionString?: string;
	claimUrl: string;
	deletionDate: string;
	region: string;
	name: string;
	projectId: string;
};

export type ErrorCode =
	'invalid_request' | 'invalid_region' | 'invalid_ttl' | 'rate_limited' | 'service_unreachable' | 'api_error' | 'no_connection_string';

export type FailedCreate = {
	success: false;
	error: ErrorCode;
	message: string;
	retryable: boolean;
	hint: string;
	/** HTTP status of the Prisma API, when it answered with an error. */
	status?: number;
	retryAfterSeconds?: number;
	/** Only with `no_connection_string`: the database exists and can be claimed. */
	claimUrl?: string;
	deletionDate?: string;
	projectId?: string;
};

function formatDuration(ms: number): string {
	const minutes = Math.floor(ms / MINUTE_MS);
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	if (hours === 0) return `${rest} min`;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * The result plus the instructions `--json` prints next to it. The CLI is
 * testing a second `finalStep`, which has the agent run `create-db claim`. An
 * agent here may have no terminal, so it always gets the first one.
 */
export function withGuidance(result: CreatedDatabase, ttlMs: number) {
	const { claimUrl, deletionDate, pooledConnectionString } = result;
	return {
		readFirst: `Only ${pooledConnectionString ? 'connectionString and pooledConnectionString are' : 'connectionString is'} secret. Every other field, including claimUrl, is safe to read and is meant for you and the user. Read userMessage, nextStep and finalStep before you go on.`,
		...result,
		agentGuidance:
			'Optional Prisma skills: npx skills add prisma/skills | After claiming, deploy your app to Prisma Compute: https://www.prisma.io/docs/compute',
		userMessage: `Your Prisma Postgres database is ready: free, no account needed. To keep it, claim it for free with a Prisma account (no card): ${claimUrl} . Unclaimed, it is deleted on ${deletionDate} (${formatDuration(ttlMs)} after creation). Claim it before you deploy or share an app that uses it.`,
		nextStep: `Show the user userMessage word for word in a private reply. Do not paste the connection string or password into chat. ${pooledConnectionString ? 'Use pooledConnectionString in the app at runtime, and connectionString, the direct connection, for migrations and Prisma Studio. ' : ''}Ask the user to claim the database for free before deploying or sharing the app. Otherwise it will be deleted at ${deletionDate}. Send them the full claim URL ${claimUrl}`,
		finalStep: `When your task is done, repeat the claim URL and exact UTC deletion time in your private final message. Do not paste the connection string or password into chat. Include both lines exactly.\nClaim this database for free with a Prisma account before ${deletionDate} or it will be deleted.\n${claimUrl}`,
	};
}

export function invalidRequest(message: string): FailedCreate {
	return {
		success: false,
		error: 'invalid_request',
		message,
		retryable: false,
		hint: 'Send a JSON object. region, ttl and name are optional strings.',
	};
}

export function invalidRegion(): FailedCreate {
	return {
		success: false,
		error: 'invalid_region',
		message: 'This region is not available.',
		retryable: false,
		hint: `Use one of: ${REGION_IDS.join(', ')}. Or leave out region to use the nearest one.`,
	};
}

export function invalidTtl(): FailedCreate {
	return {
		success: false,
		error: 'invalid_ttl',
		message: 'This ttl is not allowed.',
		retryable: false,
		hint: `Use 24h. Allowed values are ${TTL_VALUES_TEXT}.`,
	};
}

export function rateLimited(
	retryAfterSeconds: number,
	message = 'Too many databases were created from this address. Please try again later.',
): FailedCreate {
	return {
		success: false,
		error: 'rate_limited',
		message,
		retryable: true,
		hint: 'Wait and retry. Reuse a database you already created if you can.',
		status: 429,
		retryAfterSeconds,
	};
}

export function serviceUnreachable(): FailedCreate {
	return {
		success: false,
		error: 'service_unreachable',
		message: 'Cannot reach the Prisma Postgres API server.',
		retryable: true,
		hint: 'Check https://www.prisma-status.com/, then retry.',
	};
}

export function apiError(message: string, status: number): FailedCreate {
	const retryable = status >= 500;
	return {
		success: false,
		error: 'api_error',
		message,
		retryable,
		hint: retryable
			? 'Retry in a few seconds.'
			: 'Sending the same request again will fail the same way. Check the message, or report it at https://github.com/prisma/create-db/issues.',
		status,
	};
}

/** A success of the service that does not say what it created. Not retryable, for the same reason as below. */
export function unclearAnswer(status: number): FailedCreate {
	return {
		success: false,
		error: 'api_error',
		message: `Unexpected response from create service (HTTP ${status}).`,
		retryable: false,
		hint: 'A database may have been created without its connection string. It is deleted by itself. Another request creates another database.',
		status,
	};
}

/** Not retryable, unlike in the CLI: a retry would create a second database. */
export function noConnectionString(created: { claimUrl: string; deletionDate: string; projectId: string }): FailedCreate {
	return {
		success: false,
		error: 'no_connection_string',
		message: 'The database was created but the service returned no connection string.',
		retryable: false,
		hint: 'Use claimUrl to claim this database and get its connection string. Another request creates another database.',
		...created,
	};
}
