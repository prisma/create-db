# create-db

`create-db` is an open-source CLI tool and library that provisions [**temporary Prisma Postgres databases**](https://www.prisma.io/postgres?utm_source=create_db_npm_docs) with a single command.

Each database is available for **72 hours** by default. To keep the database permanently, you can **claim it for free** using the URL displayed in the output.

This tool is designed for developers and coding agents who need a Postgres database now, without manual setup or creating an account: to test, to prototype, or to back an app they deploy or share. For a deployed app, claim the database before its deletion time: an unclaimed database is deleted, and the app stops working.

## Installation and Usage

No installation required (Node.js 20.12 or newer). Simply run:

```bash
npx create-db@latest
```

You can also use these aliases:

```bash
npx create-pg@latest
npx create-postgres@latest
```

## Use with coding agents

- Run `npx create-db@latest --json` and read the one JSON object on stdout.
- Give the user `claimUrl` and `deletionDate`: unclaimed, the database is deleted then (or show `userMessage`, which has both).
- Create one database per task and reuse it; don't run the command again to retry a later step.
- `--env .env` writes `CLAIM_URL` and `DATABASE_URL`. If `connectionString` is null, the CLI still writes `CLAIM_URL` but keeps any existing `DATABASE_URL`. That URL belongs to the previous database. Do not use it for the new one.
- `connectionString` (and `DATABASE_URL`) is a Postgres connection string, `postgresql://…`, for Prisma ORM, `psql` or any Postgres driver: the direct endpoint, or the pooled one if the service returns no direct endpoint.

## CLI Usage

### Commands

```bash
npx create-db            # Create a new database (default command)
npx create-db create     # The same, with the command named
npx create-db regions    # List available regions
```

When you pipe or redirect stdout, run in CI, or use a recognized coding agent,
the default command prints three plain lines with the connection string, claim
URL and UTC deletion time. Use `--json` for structured output. Set `NO_COLOR`
to turn off terminal colors.

`--interactive` needs a terminal for input and for the region picker. The picker
uses stdout by default and stderr with `--json`. In CI or an agent, use
`--region <id>` instead. Run `create-db regions` to list the IDs.

### Options

| Flag | Alias | Description |
|------|-------|-------------|
| `--region <region>` | `-r` | AWS region for the database |
| `--interactive` | `-i` | Interactive mode to select a region |
| `--json` | `-j` | Output machine-readable JSON |
| `--env <path>` | `-e` | Write DATABASE_URL and CLAIM_URL to specified .env file |
| `--ttl <duration>` | `-t` | Custom database TTL (`30m`, `1h` ... `72h`) |
| `--copy` | `-c` | Copy connection string to clipboard |
| `--quiet` | `-q` | Output only the connection string (the claim URL goes to stderr) |
| `--open` | `-o` | Open claim URL in browser |
| `--user-agent <agent>/<version>` | `-u` | Identify the calling tool. The label appears in the claim URL. Omit secrets and personal data. |
| `--help` | `-h` | Show help message |
| `--version` | | Show version |

### Available Regions

- `ap-southeast-1` - Asia Pacific (Singapore)
- `ap-northeast-1` - Asia Pacific (Tokyo)
- `eu-central-1` - Europe (Frankfurt)
- `eu-west-3` - Europe (Paris)
- `us-east-1` - US East (N. Virginia)
- `us-west-1` - US West (N. California)

### Examples

```bash
# Create database in auto-detected nearest region
npx create-db

# Create database in a specific region
npx create-db --region eu-west-3
npx create-db -r us-east-1

# Interactive region selection
npx create-db --interactive
npx create-db -i

# Output as JSON (useful for scripting)
npx create-db --json
npx create-db -j

# Write connection string to .env file
npx create-db --env .env
npx create-db -e .env.local

# Set custom TTL
npx create-db --ttl 1h
npx create-db -t 12h

# Copy connection string to clipboard
npx create-db --copy
npx create-db -c

# Only print connection string
npx create-db --quiet
npx create-db -q

# Open claim URL in browser
npx create-db --open
npx create-db -o

# Combine flags
npx create-db -r eu-central-1 -j
npx create-db -i -e .env
npx create-db -t 24h -c -o

# List available regions
npx create-db regions

# List available regions as JSON
npx create-db regions --json
```

### JSON Output

When using `--json` with `create`, the output includes:

```json
{
  "success": true,
  "connectionString": "postgresql://user:pass@host:5432/postgres?sslmode=require",
  "claimUrl": "https://create-db.prisma.io/claim?projectID=...",
  "deletionDate": "2025-12-13T12:00:00.000Z",
  "region": "us-east-1",
  "name": "2025-12-12T12:00:00.000Z",
  "projectId": "proj_...",
  "userMessage": "Your Prisma Postgres database is ready: free, no account needed. To keep it, claim it for free with a Prisma account (no card): https://create-db.prisma.io/claim?projectID=... . Unclaimed, it is deleted on 12/13/2025, 12:00:00 PM UTC. Claim it before you deploy or share an app that uses it.",
  "nextStep": "Show the user userMessage, word for word, in your reply. The database is deleted at 2025-12-13T12:00:00.000Z unless the user claims it, which keeps it for free. If an app you deploy or share uses this database, the user must claim it before then or the app stops working. Give the user this claim URL: https://create-db.prisma.io/claim?projectID=...",
  "finalStep": "When your task is done, show the user this claim URL again in your final message, even if you showed it before. Unclaimed, the database is deleted at 2025-12-13T12:00:00.000Z. Claim URL: https://create-db.prisma.io/claim?projectID=..."
}
```

`userMessage`, `nextStep` and `finalStep` are for agents and scripts that run `create-db` for someone else: the database is deleted at `deletionDate` unless that person opens `claimUrl` and claims it.

| Field | When to use it |
|-------|----------------|
| `userMessage` | A sentence to show the user as is, with the claim URL and the deletion time. |
| `nextStep` | What to do right away: show `userMessage` and give the user the claim URL. Ends with the claim URL. |
| `finalStep` | What to do at the end of the task: show the claim URL again in the final message. Ends with the claim URL. |

Add `--env <path>` to also write `DATABASE_URL` and `CLAIM_URL` to that file. If `connectionString` is null, the CLI writes the new `CLAIM_URL` and leaves any existing `DATABASE_URL` unchanged. If the file can't be written, the JSON is still printed and the command exits with code 1.

When using `--json` with `regions`, the output is an array of region objects:

```json
[
  {
    "id": "us-east-1",
    "name": "US East (N. Virginia)",
    "status": "available"
  }
]
```

### Environment File Output

When using `--env`, the following variables are written to the specified file. If the file already has `DATABASE_URL` or `CLAIM_URL`, that line gets the new value in place, and any later duplicate of the key is removed; keys it lacks are appended. Other lines are left unchanged.

```env
DATABASE_URL="postgresql://user:pass@host:5432/postgres?sslmode=require"
CLAIM_URL="https://create-db.prisma.io/claim?projectID=..."
```

The CLI also prints the claim URL and deletion time, so the person running it can claim the database before it is deleted.

### JSON errors

With `--json`, a failed command exits with code 1 and prints one JSON object on stdout. Interactive prompts go to stderr. Check the exit code as well as `success`.

If the database was created with a connection string but `--env` could not write the file, stdout still contains the success object with `success: true`, `connectionString` and `claimUrl`. The file error goes to stderr. Save the returned values yourself. Running the command again creates another database.

If the service created a project without a connection string, use `claimUrl` to claim that project and get its connection string. With `--env`, the CLI writes the new `CLAIM_URL` and keeps an existing `DATABASE_URL`, which still points to the previous database.

For errors with `success: false`, `error` says what failed, `retryable` says whether another attempt can work, and `hint` says what to do.

```json
{
  "success": false,
  "error": "invalid_ttl",
  "message": "option '-t, --ttl [duration]' argument '99h' is invalid. ...",
  "retryable": false,
  "hint": "Use --ttl 24h. Allowed values are 30m, or 1h-72h."
}
```

| `error` | `retryable` | When |
|---------|-------------|------|
| `invalid_flag` | `false` | An unknown flag or argument |
| `invalid_region` | `false` | An unknown or unavailable `--region` |
| `invalid_ttl` | `false` | A `--ttl` outside `30m` or `1h` to `72h` |
| `interactive_needs_tty` | `false` | `--interactive` without a terminal |
| `service_unreachable` | `true` | The Prisma Postgres API can't be reached |
| `rate_limited` | `true` | Too many requests; `retryAfterSeconds` is included when the service says how long to wait |
| `api_error` | `true` for a 5xx or missing HTTP status, otherwise `false` | The API refused the request or returned an unusable response |
| `no_connection_string` | `true` | The database was created without a connection string; `claimUrl`, `deletionDate` and `projectId` are included |
| `unexpected_error` | `false` | Anything else |

## Programmatic API

You can also use `create-db` as a library in your Node.js applications:

```bash
npm install create-db
# or
bun add create-db
```

### `create(options?)`

Create a new Prisma Postgres database programmatically.

```typescript
import { create } from "create-db";

const result = await create({ region: "us-east-1" });

if (result.success) {
  console.log(`Connection string: ${result.connectionString}`);
  console.log(`Claim URL: ${result.claimUrl}`);
  console.log(`Expires: ${result.deletionDate}`);
} else {
  console.error(`Error: ${result.message}`);
}
```

#### Options

| Option | Type | Description |
|--------|------|-------------|
| `region` | `RegionId` | AWS region for the database (optional, defaults to `us-east-1`) |
| `userAgent` | `string` | Custom user agent string for tracking (optional) |
| `ttl` | `string` | TTL string (`30m`, `1h` ... `72h`) |

### `regions()`

List available Prisma Postgres regions.

```typescript
import { regions } from "create-db";

const availableRegions = await regions();
console.log(availableRegions);
// [{ id: "us-east-1", name: "US East (N. Virginia)", status: "available" }, ...]
```

### Type Guards

```typescript
import { create, isDatabaseSuccess, isDatabaseError } from "create-db";

const result = await create();

if (isDatabaseSuccess(result)) {
  // result is DatabaseResult
  console.log(result.connectionString);
}

if (isDatabaseError(result)) {
  // result is DatabaseError
  console.error(result.message);
}
```

### Types

```typescript
import type {
  Region,
  RegionId,
  CreateDatabaseResult,
  DatabaseResult,
  DatabaseError,
  ProgrammaticCreateOptions,
} from "create-db";

// RegionId is a union type of available regions
type RegionId = "ap-southeast-1" | "ap-northeast-1" | "eu-central-1" | "eu-west-3" | "us-east-1" | "us-west-1";

// DatabaseResult (success)
interface DatabaseResult {
  success: true;
  connectionString: string | null;
  claimUrl: string;
  deletionDate: string;
  region: string;
  name: string;
  projectId: string;
  userAgent?: string;
}

// DatabaseError (failure)
interface DatabaseError {
  success: false;
  error: string;
  message: string;
  raw?: string;
  details?: unknown;
  status?: number;
}

// CreateDatabaseResult is DatabaseResult | DatabaseError
```

### Region Validation with Zod

```typescript
import { RegionSchema } from "create-db";

// Validate region input
const result = RegionSchema.safeParse("us-east-1");
if (result.success) {
  console.log("Valid region:", result.data);
}
```

### Opening the claim page

After creation, follow the printed claim URL whenever you are ready. To open the page immediately, run `create-db --open`.

## Claiming a Database

When you create a database, it is temporary and will be deleted after **72 hours** by default. A shorter `--ttl` value deletes it sooner.

The output includes a **claim URL** that allows you to keep the database permanently for free.

**What claiming does:**

- Moves the database into your Prisma Data Platform account
- Prevents it from being auto-deleted
- Lets you continue using the database as a long-term instance

### Check or claim a database later

Use the `projectId` from the create output:

```bash
npx create-db status proj_abc123          # unclaimed, or already claimed or expired
npx create-db status proj_abc123 --json   # {"success":true,"projectId":"...","state":"unclaimed","claimUrl":"..."}
npx create-db claim proj_abc123           # print the claim URL
npx create-db claim proj_abc123 --open    # open it in your browser
```

`unclaimed` means the database is available to claim. `claimed_or_deleted` means the service could not find it among unclaimed databases. It may already be claimed, expired, or the project ID may be incorrect. Use `claim` to get the link and sign in to check. If the status service is unavailable, `claim` still gives you the link.

| Command | Exit code |
|---|---|
| `status`, database `unclaimed` or `claimed_or_deleted` | 0 |
| `status`, state can't be read (service down, rate limited, unexpected answer) | 1 |
| `claim`, any state | 0 |
| either, invalid project ID or misconfigured `CLAIM_DB_WORKER_URL` | 1, no request made |

With `--json`, both commands report an invalid project ID or claim service URL with `success: false`, `error`, `message`, `retryable`, and `hint`.

If the status lookup fails, `status --json` exits with code 1 and uses the same error format. The lookup error is `rate_limited`, `service_unreachable`, or `api_error`.

In that case, `claim --json` still exits with code 0 and returns `success: true`, `projectId`, and `claimUrl` without `state`. Success means the CLI generated a link. You still need to open it and sign in to claim the database.

## Next Steps

- Refer to the [Prisma Postgres documentation](https://www.prisma.io/docs/postgres/introduction/npx-create-db) for more details.
