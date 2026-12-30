const instructions = `Use create-db when a task needs temporary PostgreSQL and no database is configured. No account is needed to create one. Reuse an existing database unless the user asks for a new one.

1. Run npx create-db@latest --json once per task. It needs Node.js 20.12 or newer. To identify your tool, pass --user-agent <agent>/<version>. This label appears in the claim URL. Never include secrets or personal data.
2. Read the JSON object on stdout. Use pooledConnectionString in the app at runtime, and connectionString, the direct one, for migrations and Prisma Studio. If pooledConnectionString is absent, use connectionString for both. An app that uses LISTEN/NOTIFY, session-level SET, or queries that can run longer than 10 minutes needs connectionString at runtime too. If the connectionString host is pooled.db.prisma.io, no direct connection was returned: tell the user, because these features do not work through the pooler. If pooledReady is false, retry pooledConnectionString for up to 30 seconds, or use connectionString until then. Keep credentials out of logs, chat and source control. Save projectId for recovery.
   - To also save them to a file, add --env .env to the create command. It writes DATABASE_URL (direct), DATABASE_URL_POOLED, CLAIM_URL and DATABASE_EXPIRES_AT. Without a pooled string, DATABASE_URL_POOLED is not written, and one already in the file belongs to another database.
3. At the end of the task, follow finalStep in the JSON, including any question for the user. Give the user the complete claimUrl and exact UTC deletionDate (ISO 8601, to the second) in your final reply. Ask them to open the link and sign in with a free Prisma account to keep the database before it expires. An unclaimed database is deleted after 72 hours by default. A shorter --ttl changes the deadline.
   - Before that reply, re-check the link and deadline. If --env .env was written (the create command exited with code 0), run npx create-db@latest status --json. It reads CLAIM_URL from .env (or the file given with --env), adds remainingSeconds and never prints DATABASE_URL. Otherwise, use status <projectId> --json.

## Without a terminal

- Connect the MCP server https://create-db.prisma.io/mcp (Streamable HTTP, no sign-in) and call create_temporary_prisma_postgres_database once per task.
- Or send POST https://create-db.prisma.io/v1/databases with Content-Type: application/json.
- Both return the JSON described above, without ready and pooledReady, and do not wait for the database. If the first connection fails, retry the connection for up to 30 seconds instead of creating another database.
- Running the command again in the same folder, as described below, works only with the command: a repeated request never returns an earlier database. After invalid_request, invalid_region, invalid_ttl or rate_limited, no database was created, so correct the request or wait, and send it again. After any other error, send it again at most once, and only if retryable is true: the first request may have created a database that nobody can reach.
- The re-check above needs a terminal. Without one, skip it and give the user the claimUrl and deletionDate from the create response.

## Recovery

- If creation returns a claimUrl, the database exists even if the command exits with an error. For no_connection_string with retryable true, run the same command again in the same folder, within an hour of the first run: you can get the same database with a connection string. Otherwise, give the user the link and deadline so they can claim it and get credentials in Console.
- If the command was killed before it printed a result, also run it again in the same folder, within an hour of the first run. If a database was created, you can get that one, with reused true. After a run that succeeded, the command creates another database.
- To check a project by ID, run npx create-db@latest status <projectId> --json. A claimed_or_deleted result can also mean the ID is wrong.
- To recover the link, run npx create-db@latest claim <projectId> --json. This generates a link even if the lookup fails. It does not complete the claim.
- For rate_limited, wait for retryAfterSeconds when provided. Check error, hint and retryable before retrying any failed request.

[CLI reference](https://www.prisma.io/docs/postgres/create-db-reference)
[JSON errors](https://www.prisma.io/docs/postgres/error-reference#create-db-json-errors)
[Claim a database](https://www.prisma.io/docs/postgres/npx-create-db#claiming-your-database)
`;

export function agentGuide(header: string) {
  return new Response(`${header}\n\n${instructions}`, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
