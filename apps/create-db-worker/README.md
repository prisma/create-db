# Create DB Worker

Cloudflare Worker that creates Prisma database projects via the Prisma API.

## API Endpoints

- `POST /create` - Create a new database project
- `GET /regions` - List available regions
- `GET /regions/closest` - The region closest to the caller, `{"region":"eu-central-1"}`, or `{"region":null}` when Cloudflare does not know where the request came from

For agents that can't run `npx create-db`. The claim worker passes these paths on from `create-db.prisma.io` through its service binding (`agentApi`), which is the address to document. They answer only while the variable `AGENT_API` in `wrangler.jsonc` is `on`; otherwise `create-db.prisma.io` answers `404` and this worker `405`:

- `POST /mcp` - MCP server over Streamable HTTP, without sign-in and without sessions
- `POST /v1/databases`, `GET /v1/regions` - Versioned HTTP API, described in [`HTTP_API.md`](HTTP_API.md)

## Key Files

- **Main Logic:** [`src/index.ts`](src/index.ts) - Handles routing, project creation, and rate limiting
- **Delete Workflow:** [`src/delete-workflow.ts`](src/delete-workflow.ts) - Deletes an unclaimed database at its deletion time (72 hours after creation by default, sooner with a shorter `ttlMs`). Leaves a claimed one alone
- **Daily Sweep:** [`src/delete-stale-workflow.ts`](src/delete-stale-workflow.ts) - Deletes unclaimed databases that are still there 15 minutes after the longest lifetime, and sends a `create_db:sweep_finished` PostHog event with the counts. A rise in `deleted-projects` is a sign that delete workflows are failing
- **Deletion Time:** [`src/project-expiry.ts`](src/project-expiry.ts) - `POST /create` returns the deletion time as `deletionDate` (ISO 8601 UTC) and keeps it per project for the claim page. After a claim or a deletion it keeps only which of the two it was, for 90 days
- **Rate Limiter:** [`src/rate-limiter.ts`](src/rate-limiter.ts) - 100 requests/minute limit
- **Agent API:** [`src/agent-api/`](src/agent-api/) - The MCP server and the `/v1` HTTP API. Both return the JSON of `create-db --json`; `packages/create-db/__tests__/agent-api-contract.test.ts` fails when the two differ. MCP creates have a limiter of their own (`MCP_RATE_LIMITER`, 20 a minute), `/v1` uses `PROGRAMMATIC_RATE_LIMITER` (5 a minute), and `AGENT_API_RATE_LIMITER` (300 a minute) counts requests of any kind to both. Both send `create_db:database_created` with `source` `mcp` or `api`
- **Configuration:** [`wrangler.jsonc`](wrangler.jsonc) - KV namespace and deployment settings

## Development

```bash
npm install
npx wrangler dev
```

**Switching the agent API on or off:** change `AGENT_API` in `wrangler.jsonc` and merge. To close it at once, set it to `off` in the Cloudflare dashboard; the next deploy brings back the value from the file, so change the file too.

To try the MCP server, set `AGENT_API`, then add it to a client:

```bash
npx wrangler dev --var AGENT_API:on
claude mcp add --transport http create-db http://localhost:8787/mcp
```

Every create through a local worker with a real `INTEGRATION_TOKEN` makes a real database.

## Secrets

Create `.dev.vars` for local development:
```env
INTEGRATION_TOKEN=your_integration_token_here
```

## Deployment

```bash
npx wrangler deploy
```

## Monitoring

Each create whose upstream answer is JSON writes one data point to the `create_db_dataset` Analytics Engine dataset, also when that answer is an error:

| Column | Value |
|---|---|
| `blob1` | `database_created` |
| `blob2` | Region of the create request, such as `eu-central-1`, or `other` when it does not look like one |
| `double1` | Milliseconds from sending the request to `POST https://api.prisma.io/v1/projects` until its answer is read |
| `double2` | HTTP status of that answer |

When the create request carries an `analytics` event, that PostHog event gets the same two values as `upstream-duration-ms` and `upstream-status-code`. Nothing is recorded when the upstream call throws or its answer is not JSON. Older data points lack the numbers, the region or both, so leave them out of averages and comparisons.

[Cloudflare Dashboard](https://dash.cloudflare.com/0ef7f922ce028e16c1a44d98c86511b0/workers/services/view/create-db-worker/production/metrics)
