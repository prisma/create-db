# Create DB Worker

Cloudflare Worker that creates Prisma database projects via the Prisma API.

## API Endpoints

- `POST /create` - Create a new database project
- `GET /regions` - List available regions
- `GET /regions/closest` - The region closest to the caller, `{"region":"eu-central-1"}`, or `{"region":null}` when Cloudflare does not know where the request came from

For agents that can't run `npx create-db`. The claim worker passes these paths on from `create-db.prisma.io` through its service binding (`agentApi`), which is the address to document. They answer only while the variable `AGENT_API` in `wrangler.jsonc` is `on`; otherwise `create-db.prisma.io` answers `404` and this worker `405`:

- `POST /mcp` - MCP server over Streamable HTTP, without sign-in and without sessions
- `POST /v1/databases`, `GET /v1/regions` - Versioned HTTP API, described in [`HTTP_API.md`](HTTP_API.md)

To keep a database without the claim page, see [Keeping a Database by Email](#keeping-a-database-by-email):

- `POST /keep/request` - Asks for an email with a code
- `POST /keep/confirm` - Finishes with the code

## Safe Retries

A client can send an `Idempotency-Key` header with `POST /create`. If it loses the answer, it sends the same request with the same key again and gets the same database. Without the header, every request creates a new database.

- **The key is a password.** Anyone who has it can get a connection string for the database. Use a new random version 4 UUID for each database, for example the output of `uuidgen`. Do not put it in a URL or a log. Other formats and UUIDs from documentation are refused.
- **A repeat returns** the same project, name and region, the deletion time the database has now, a new connection string and `reused: true`. The first connection string keeps working. A request that arrives while the first one is still running waits for it.
- **A key is remembered** until the deletion time its database had at first, so a repeat after that time creates a new one. The worker keeps the SHA-256 of the key, the ids, names, region and lifetime. It never keeps the key or a connection string.
- **Rate limits:** a repeat counts against the general limit, but not against the stricter one for databases created from code. A new key counts against both.

| Status | `error` | Meaning |
|---|---|---|
| 400 | `invalid_idempotency_key` | The key is not a random version 4 UUID |
| 403 | `no_more_credentials` | The key used its 5 attempts to get a new connection string, lost and failed ones included. Use a new key for another database |
| 409 | `create_in_progress` | The result of an earlier create is not known. Repeat after the seconds in `Retry-After`, at most 60 |
| 410 | `database_gone` | The database was claimed or deleted. Use a new key for another database |
| 422 | `idempotency_key_mismatch` | The key was used with another `region` or `ttlMs` |
| 502 | `upstream_unavailable` | The Prisma API gave no complete answer. Repeat with the same key after `Retry-After` |
| 503 | `idempotency_unavailable` | The worker could not look up the key or finish the request, and does not create a database without it. Repeat with the same key after `Retry-After` |

An error from the Prisma API is passed on as it is. After a 4xx on a create, no database was made, so the next request with the same key can create one at once. After a 5xx or no answer, one may have been made: the key is blocked for 60 seconds, and the answer has `Retry-After`. An error on a repeat for a database that exists blocks nothing.

**A second database is still possible** in one case: the Prisma API made the first one, its answer was a 5xx or was lost before the worker could store it, and the client repeats the request after those 60 seconds. Nobody has the first database's connection string or claim link, and the daily sweep deletes it.

**Turning it off:** `GET /health` answers `"idempotencyKeys": true`, and the CLI sends a key only when it does. Take that field out and deploy.

**Deploying and rolling back:** the first deploy creates the `IdempotentCreate` class (migration `v3` in `wrangler.jsonc`). Cloudflare applies a migration only in a full deploy, so a preview build of a branch that adds one fails. It also cannot roll back to a version from before a migration. To undo this change, deploy a new version that ignores the header, and keep the class and the migration.

## Keeping a Database by Email

An unclaimed database lives for 72 hours at most. A user can also keep it without the claim page: the Prisma platform sends an email with a code and a button, and either of them moves the database to the user's free account. This is switched off by default.

| Path | What it does |
|---|---|
| `POST /keep/request` | Checks that the caller has the connection string, moves the deletion time to 30 days after the first request, and has the platform send the email. Answers `202` |
| `POST /keep/confirm` | Checks the same, and has the platform move the database if the code is right. Answers `200` |

- Both take and return JSON. [`src/keep/contract.ts`](src/keep/contract.ts) has every answer. An error looks like an error of `create-db --json`.
- If the platform refuses a request, the earlier deletion time comes back. If it gives no clear answer, the later one stays, and the same request can be sent again.
- For the page behind the button, the claim worker can call `readKeepLink`, `confirmKeepLink` and `declineKeepLink` through its service binding. After "This wasn't me", the database is deleted 72 hours later at most, unless somebody has asked with another address since. If that stops half-way, opening the link again finishes it. `getClaimLinkEnd` says when the public claim link stops working: at the first deletion time, also when the database lives longer.
- `agentOffer` in the answer of `POST /create` says what an agent should offer the user when its task is done: `email`, or `link` for the claim link. Only requests from the `create-db` command get it.
- The PostHog events are `create_db:keep_requested`, `create_db:keep_failed`, `create_db:keep_page_viewed`, `create_db:keep_declined` and `create_db:claim_successful`. There are none for a database that somebody asked to keep with telemetry off.

**Switching it on or off:** set the variable `AGENT_SIGNUP` in the Cloudflare dashboard. Do not put it in `wrangler.jsonc`: a value in the file comes back with every deploy.

| `AGENT_SIGNUP` | `agentOffer` | `POST /keep/request` | Codes and buttons in sent emails |
|---|---|---|---|
| `off`, or not set | none | refused | work |
| `quiet` | none | works | work |
| `test` | `email` for one half of the databases, `link` for the other | works | work |
| `on` | `email` | works | work |
| `closed` | none | refused | do not work. "This wasn't me" still does |

Upper case and spaces around the value do not matter. Any other value counts as `off`, which leaves the codes and buttons working.

The variable `PLATFORM_API_URL` sends these calls, and no others, to another address than `https://api.prisma.io`, for tests.

**Rolling back:** once a deletion time has moved, never go back to a version without the check in [`src/delete-project.ts`](src/delete-project.ts) and the date check in [`src/delete-stale-workflow.ts`](src/delete-stale-workflow.ts). The daily sweep of an older version deletes everything older than 72 hours, so it would also delete every database that somebody asked to keep. A version without `getClaimLinkEnd` would let claim links work again that have ended. To stop new requests, use the switch.

## Key Files

- **Main Logic:** [`src/index.ts`](src/index.ts) - Handles routing, project creation, and rate limiting
- **Delete Workflow:** [`src/delete-workflow.ts`](src/delete-workflow.ts) - Deletes an unclaimed database at its deletion time (72 hours after creation by default, sooner with a shorter `ttlMs`). Leaves a claimed one alone, and one whose deletion time was moved
- **Daily Sweep:** [`src/delete-stale-workflow.ts`](src/delete-stale-workflow.ts) - Deletes unclaimed databases that are still there 15 minutes after the longest lifetime, and sends a `create_db:sweep_finished` PostHog event with the counts. A rise in `deleted-projects` is a sign that delete workflows are failing
- **Project Record:** [`src/project-expiry.ts`](src/project-expiry.ts) - One per project. It holds the deletion time, which `POST /create` returns as `deletionDate` (ISO 8601 UTC) and the claim page shows. The delete workflow and the daily sweep ask it right before they delete a project. After a claim or a deletion it holds which of the two it was, for 90 days
- **Proof of a Connection String:** [`src/keep-proof.ts`](src/keep-proof.ts) - Hashes in the project record that let someone show they have the connection string without sending it. The worker never stores the string or its password
- **Keeping by Email:** [`src/keep/`](src/keep/) - The two paths, the calls to the platform and the texts of the errors. `KEEP_RATE_LIMITER` allows 10 calls a minute
- **Safe Retries:** [`src/idempotent-create.ts`](src/idempotent-create.ts) - Keeps the database of each `Idempotency-Key`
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

[Cloudflare Dashboard](https://dash.cloudflare.com/16b32bbb36161aca01a6357a37bc453e/workers/services/view/create-db-worker/production/metrics)
