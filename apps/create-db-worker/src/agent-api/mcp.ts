import { createMcpHandler, McpServer, readRequestBody } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { REGION_IDS, serviceUnreachable, TTL_VALUES_TEXT } from './contract';
import { availableRegions, createDatabase, type AgentApiContext } from './create';

/** Two short arguments fit many times over. */
const MAX_BODY_BYTES = 64 * 1024;

const CREATE_DESCRIPTION = `Create a temporary Prisma Postgres database (managed PostgreSQL) with no account and no sign-in. Returns connectionString, pooledConnectionString, claimUrl and deletionDate.

Create one database per task and reuse it: do not create one per test run.
The database is deleted at deletionDate, 72 hours after creation or after the ttl you set, unless the user claims it for free with a Prisma account at claimUrl. Always give the user claimUrl and deletionDate.
Save the connection string as DATABASE_URL in .env, or in the file the user names. Append to the file, never overwrite it, and check that Git ignores it. If DATABASE_URL is already set, ask the user before you replace it, and never leave two DATABASE_URL lines.
A new database can need a few seconds before it accepts connections. If the first connection fails, retry it for up to 30 seconds instead of creating another database.
Any PostgreSQL client works, such as psql, node-postgres or Prisma ORM.`;

/** The JSON as text for every client, and as structured content for those that read it. */
function toolResult(value: Record<string, unknown>, isError = false) {
	return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }], structuredContent: value, isError };
}

function buildServer(context: AgentApiContext): McpServer {
	const server = new McpServer(
		{ name: 'create-db', title: 'create-db for Prisma Postgres', version: '1.0.0', websiteUrl: 'https://create-db.prisma.io' },
		{
			instructions:
				'Creates temporary Prisma Postgres databases without an account. The user keeps one by claiming it for free at its claimUrl.',
		},
	);

	// The arguments are checked in createDatabase, not by this schema: a wrong
	// region then comes back with the same error code and hint as in the CLI.
	server.registerTool(
		'create_temporary_prisma_postgres_database',
		{
			title: 'Create a temporary Prisma Postgres database',
			description: CREATE_DESCRIPTION,
			inputSchema: z.object({
				region: z
					.string()
					.optional()
					.describe(`Region closest to where the app runs: ${REGION_IDS.join(', ')}. Default: the region closest to the caller.`),
				ttl: z.string().optional().describe(`Time until the unclaimed database is deleted: ${TTL_VALUES_TEXT}. Default: 72h.`),
				name: z.string().optional().describe('Name of the database, up to 100 characters. Default: the creation time.'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		},
		async (input) => {
			const result = await createDatabase(context, 'mcp', input);
			return toolResult(result, !result.success);
		},
	);

	server.registerTool(
		'list_regions',
		{
			title: 'List regions',
			description: 'List the regions where a temporary Prisma Postgres database can be created.',
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async () => {
			const regions = await availableRegions(context);
			return regions ? toolResult({ regions }) : toolResult(serviceUnreachable(), true);
		},
	);

	return server;
}

function refuse(status: number, message: string): Response {
	return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message } }, { status });
}

function isBatch(body: string): boolean {
	try {
		return Array.isArray(JSON.parse(body));
	} catch {
		// The SDK answers this one.
		return false;
	}
}

/**
 * One MCP request over Streamable HTTP, without sign-in and without sessions:
 * every request gets its own server, so any instance of this worker can answer
 * it. Clients of the 2026-07-28 and the 2025 protocol versions both work.
 *
 * There are no CORS headers, and the SDK refuses a body that is not
 * `application/json`, so a web page cannot make its visitors create databases.
 *
 * Only the 2025-03-26 protocol had batches, and one batch could hold a hundred
 * calls, so a limit per request would not mean much. They are refused.
 */
export async function handleMcp(request: Request, context: AgentApiContext): Promise<Response> {
	const handler = createMcpHandler(() => buildServer(context), {
		maxRequestBodySize: MAX_BODY_BYTES,
		// The tools never change, so there is nothing to hold a stream open for.
		maxSubscriptions: 0,
		// The message can repeat what the client sent, so only the kind is logged.
		onerror: (error) => console.warn(`MCP request refused: ${error.name}`),
	});
	if (request.method !== 'POST') {
		return handler.fetch(request);
	}
	const read = await readRequestBody(request, MAX_BODY_BYTES);
	if (read.tooLarge) {
		return refuse(413, 'The request body is too large.');
	}
	if (isBatch(read.text)) {
		return refuse(400, 'Send one message per request. Batches are not supported.');
	}
	return handler.fetch(new Request(request.url, { method: 'POST', headers: request.headers, body: read.text }));
}
