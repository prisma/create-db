# HTTP API

> Not open yet: these routes answer 404 until `AGENT_API` is switched on.

Create a temporary Prisma Postgres database with one request: no account, no API key. For a machine with Node.js, `npx create-db@latest --json` returns the same JSON and also waits until the database answers.

## What stays the same

Once open, `/v1` keeps its paths, the documented fields, the `error` codes and their meaning. New optional request fields, new answer fields and new error codes can be added at any time, so ignore what you don't know. A change that breaks a client gets a new version, `/v2`. Limits and the wording of texts for people and agents are not part of this promise.

## Create a database

```bash
curl -X POST "https://create-db.prisma.io/v1/databases" \
  -H 'Content-Type: application/json' \
  -d '{"region": "eu-west-3", "ttl": "24h"}'
```

All fields are optional, and an empty body uses the defaults. Unknown fields are ignored.

| Field | Value | Default |
|---|---|---|
| `region` | `ap-southeast-1`, `ap-northeast-1`, `eu-central-1`, `eu-west-3`, `us-east-1` or `us-west-1` | The region closest to the caller |
| `ttl` | Time until the unclaimed database is deleted: `30m`, or `1h` to `72h` | `72h` |
| `name` | 1 to 100 characters, without line breaks | The creation time |

The answer is `201`:

| Field | Meaning |
|---|---|
| `success` | `true` |
| `connectionString` | Direct connection, for migrations and Prisma Studio. Use it for everything when there is no `pooledConnectionString` |
| `pooledConnectionString` | Pooled connection, for the app at runtime. Left out when the service sends none |
| `claimUrl` | The page where a person keeps the database, for free, with a Prisma account |
| `deletionDate` | When the database is deleted unless claimed, ISO 8601 UTC |
| `region`, `name`, `projectId` | The database that was created |
| `readFirst`, `userMessage`, `nextStep`, `finalStep`, `agentGuidance` | Texts for a coding agent. The wording can change at any time |

- **Give the claim link to a person.** Without a claim, the database and its data are deleted at `deletionDate`.
- **Retry the connection, not the request.** A new database can need a few seconds before it accepts connections. Every request creates another database.
- **Keep the answer private.** It contains the password.

## List the regions

`GET https://create-db.prisma.io/v1/regions` returns `{"regions": [{"id": "eu-west-3", "name": "..."}]}`, the regions that are available now.

## Errors

A failed request returns `success: false` with `error`, `message`, `retryable` and `hint`. Decide on `error` and `retryable`; `message` and `hint` are for people.

| HTTP status | `error` | `retryable` | Meaning |
|---|---|---|---|
| 400 | `invalid_request` | `false` | The body is not a JSON object, or a field has the wrong type or length |
| 400 | `invalid_region` | `false` | Unknown region |
| 400 | `invalid_ttl` | `false` | `ttl` is not one of the allowed values |
| 405, 415 | `invalid_request` | `false` | Wrong method, or no `Content-Type: application/json` |
| 429 | `rate_limited` | `true` | Too many databases from this IP address (5 a minute) or too many requests of any kind (300 a minute). An IPv6 /64 network counts as one address. Wait `retryAfterSeconds`, also sent as `Retry-After` |
| 502 | `api_error` | depends | The Prisma API refused or failed. `status` is the status it answered with |
| 502 | `no_connection_string` | `false` | The database exists, but without a connection string. `claimUrl`, `deletionDate` and `projectId` are included |
| 503 | `service_unreachable` | `true` | Creates or regions are not available right now |
