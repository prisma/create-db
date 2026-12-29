# Create DB Worker

Cloudflare Worker that creates Prisma database projects via the Prisma API.

## API Endpoints

- `POST /create` - Create a new database project
- `GET /regions` - List available regions
- `GET /regions/closest` - The region closest to the caller, `{"region":"eu-central-1"}`, or `{"region":null}` when Cloudflare does not know where the request came from

## Safe Retries

A client can send an `Idempotency-Key` header with `POST /create`. If it loses the answer, it sends the same request with the same key again and gets the same database. Without the header, every request creates a new database.

- **The key is a password.** Anyone who has it can get a connection string for the database. Use a new random version 4 UUID for each database, for example the output of `uuidgen`. Do not put it in a URL or a log. Other formats and UUIDs from documentation are refused.
- **A repeat returns** the same project, name, region and `deletionDate`, a new connection string and `reused: true`. The first connection string keeps working. A request that arrives while the first one is still running waits for it.
- **A key is remembered** until the deletion time of its database, so a repeat after that time creates a new one. The worker keeps the SHA-256 of the key, the ids, names, region and lifetime. It never keeps the key or a connection string.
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

## Key Files

- **Main Logic:** [`src/index.ts`](src/index.ts) - Handles routing, project creation, and rate limiting
- **Delete Workflow:** [`src/delete-workflow.ts`](src/delete-workflow.ts) - Deletes an unclaimed database at its deletion time (72 hours after creation by default, sooner with a shorter `ttlMs`). Leaves a claimed one alone
- **Daily Sweep:** [`src/delete-stale-workflow.ts`](src/delete-stale-workflow.ts) - Deletes unclaimed databases that are still there 15 minutes after the longest lifetime, and sends a `create_db:sweep_finished` PostHog event with the counts. A rise in `deleted-projects` is a sign that delete workflows are failing
- **Deletion Time:** [`src/project-expiry.ts`](src/project-expiry.ts) - `POST /create` returns the deletion time as `deletionDate` (ISO 8601 UTC) and keeps it per project for the claim page. After a claim or a deletion it keeps only which of the two it was, for 90 days
- **Safe Retries:** [`src/idempotent-create.ts`](src/idempotent-create.ts) - Keeps the database of each `Idempotency-Key`
- **Rate Limiter:** [`src/rate-limiter.ts`](src/rate-limiter.ts) - 100 requests/minute limit
- **Configuration:** [`wrangler.jsonc`](wrangler.jsonc) - KV namespace and deployment settings

## Development

```bash
npm install
npx wrangler dev
```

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
