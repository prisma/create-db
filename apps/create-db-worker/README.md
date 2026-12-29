# Create DB Worker

Cloudflare Worker that creates Prisma database projects via the Prisma API.

## API Endpoints

- `POST /create` - Create a new database project
- `GET /regions` - List available regions
- `GET /regions/closest` - The region closest to the caller, `{"region":"eu-central-1"}`, or `{"region":null}` when Cloudflare does not know where the request came from

## Key Files

- **Main Logic:** [`src/index.ts`](src/index.ts) - Handles routing, project creation, and rate limiting
- **Delete Workflow:** [`src/delete-workflow.ts`](src/delete-workflow.ts) - Deletes an unclaimed database at its deletion time (72 hours after creation by default, sooner with a shorter `ttlMs`). Leaves a claimed one alone
- **Daily Sweep:** [`src/delete-stale-workflow.ts`](src/delete-stale-workflow.ts) - Deletes unclaimed databases that are still there 15 minutes after the longest lifetime, and sends a `create_db:sweep_finished` PostHog event with the counts. A rise in `deleted-projects` is a sign that delete workflows are failing
- **Deletion Time:** [`src/project-expiry.ts`](src/project-expiry.ts) - `POST /create` returns the deletion time as `deletionDate` (ISO 8601 UTC) and keeps it per project for the claim page. After a claim or a deletion it keeps only which of the two it was, for 90 days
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
