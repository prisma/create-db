# Create DB

Create temporary Prisma Postgres databases that you can claim permanently.

## Overview

This monorepo contains tools and services that enable developers to quickly provision temporary Prisma Postgres databases and optionally claim ownership to make them permanent. The system consists of:

1. **CLI Tools** - Command-line interfaces for database creation
2. **Web Interface** - Browser-based database creation at create-db.prisma.io
3. **Cloudflare Workers** - Backend services for database management and OAuth authentication
4. **Monorepo Infrastructure** - Shared tooling and versioning

## CLI Reference

### Available Flags

| Flag                  | Description                                                  | Example                |
| --------------------- | ------------------------------------------------------------ | ---------------------- |
| `--region`, `-r`      | Specify database region                                      | `--region us-east-1`   |
| `--interactive`, `-i` | Enable interactive region selection                          | `--interactive`        |
| `--json`, `-j`        | Output machine-readable JSON                                 | `--json`               |
| `--env`, `-e`         | Write `DATABASE_URL`, `DATABASE_URL_POOLED`, `CLAIM_URL` and `DATABASE_EXPIRES_AT` to the specified file | `--env .env` |
| `--ttl`, `-t`         | Set auto-delete TTL (`30m`, `1h` ... `72h`)                  | `--ttl 5h`             |
| `--copy`, `-c`        | Copy connection string to clipboard                          | `--copy`               |
| `--quiet`, `-q`       | Output only the connection string (claim URL on stderr)      | `--quiet`              |
| `--open`, `-o`        | Open claim URL in browser                                    | `--open`               |
| `--no-wait`           | Return as soon as the database is created, without waiting until it accepts a connection | `--no-wait` |
| `--help`, `-h`        | Show help information                                        | `--help`               |

### Examples

```bash
# Create database with specific region
npx create-db --region eu-west-3

# List available regions
npx create-db regions

# Interactive mode
npx create-db --interactive

# Output in JSON format
npx create-db --json

# The command returns once the direct connection works (30 s at most). The
# pooled one can need up to 20 more seconds: a warning on stderr then says so,
# and the JSON output has "pooledReady": false. If the direct one does not work
# in time, the result is still printed, with a warning and "ready": false.
# Ctrl+C or SIGTERM during the wait prints the result first, then exits with
# 130 or 143. Skip the wait:
npx create-db --no-wait

# Show help
npx create-db --help

# Write DATABASE_URL (direct: migrations and Prisma Studio), DATABASE_URL_POOLED
# (pooled: your app at runtime), CLAIM_URL and DATABASE_EXPIRES_AT (the UTC
# deletion time) to .env. If the service returns no direct connection string,
# DATABASE_URL holds the pooled one and no DATABASE_URL_POOLED is written.
# Without a connection string, the CLI still writes CLAIM_URL and
# DATABASE_EXPIRES_AT and keeps any previous DATABASE_URL.
npx create-db --env .env

# Alternative command shorthand names work the same way
npx create-pg -r us-east-1
npx create-pg -j
```

## Packages

### CLI Tools

#### `create-db` (Main Package)

- **Purpose**: Primary CLI tool for creating temporary Prisma Postgres databases
- **Commands**: `create-db`, `create-postgres`, `create-pg`
- **Features**:
  - Interactive region selection
  - Custom region specification
  - Connection string output
  - Claim URL generation
  - Analytics tracking

#### `create-pg` & `create-postgres` (Alias Packages)

- **Purpose**: Alternative command names for the same functionality
- **Dependencies**: Workspace dependency on `create-db`
- **Usage**: Provides `create-pg` and `create-postgres` commands

### Web Interface

### Option 1: Using the web interface (recommended)

The create-db web application provides a browser-based interface for creating and managing your databases.

**Key features:**

- No installation required - works directly in your web browser
- Visual interface for database management
- Easy connection string display and copying
- Built-in schema viewer and editor
- Direct integration with Prisma Studio
- Simple database claiming workflow

**Getting started:**

1. Visit [create-db.prisma.io](https://create-db.prisma.io) in your web browser
2. Click "Create with the web interface"
3. Modify your schema and interact with the Studio
4. Copy the provided connection strings for your project
5. Claim your database to make it permanent

### Backend Services

#### `create-db-worker` (Cloudflare Worker)

- **Purpose**: Handles database creation via Prisma API
- **Features**:
  - Rate limiting (100 requests/minute)
  - Region listing endpoint
  - Automatic 72-hour deletion scheduling
  - Health check endpoint
  - Analytics tracking

**API Endpoints**:

- `GET /health` - Service health check
- `GET /regions` - List available Prisma Postgres regions
- `GET /regions/closest` - The region closest to the caller
- `POST /create` - Create new database project

#### `claim-db-worker` (Cloudflare Worker)

- **Purpose**: Handles OAuth-based database ownership transfer and serves the web interface
- **Features**:
  - Prisma OAuth authentication
  - Rate limiting (100 requests/minute)
  - Secure project transfer
  - User-friendly HTML interfaces
  - Analytics tracking
  - Web application hosting

**API Endpoints**:

- `GET /claim?projectID=...` - Show claim page (an optional `region=` is kept for a replacement database)
- `GET /auth/callback` - OAuth callback handler
- `GET /expired?projectID=...` - Shown when the database was deleted before it was claimed; one button creates a new database in the same region and claims it

## Quick Start

### Option 1: Using the CLI

```bash
# Create a database with default settings
npx create-db

# Create a database in a specific region
npx create-db --region us-east-1

# Interactive mode to select region
npx create-db --interactive

# Alternative command names
npx create-pg --region eu-west-3
npx create-postgres --interactive
```

### Option 2: Using the Web Interface

Visit [create-db.prisma.io/web](https://create-db.prisma.io/web) to create databases directly in your browser. No installation required - just click "Create Database Online" to get started.

### Environment Setup

For local development, create a `.env` file in the `packages/create-db/` directory:

```env
# Local development
CREATE_DB_WORKER_URL="http://127.0.0.1:8787"
CLAIM_DB_WORKER_URL="http://127.0.0.1:9999"

# Production (default)
# CREATE_DB_WORKER_URL="https://create-db-temp.prisma.io"
# CLAIM_DB_WORKER_URL="https://create-db.prisma.io"
```

The CLI reads these two only from its own environment, not from a `.env` file it finds, so pass the file to Node:

```bash
node --env-file=packages/create-db/.env packages/create-db/dist/cli.mjs
```

## Development Setup

### Prerequisites

- Node.js 22.12+ (the published CLIs run on Node.js 20.12+)
- pnpm
- Cloudflare account (for worker development)

### Installation

```bash
# Clone the repository
git clone https://github.com/prisma/create-db.git
cd create-db

# Install dependencies for every package (pnpm workspace)
pnpm install
```

### Local Development

#### 1. Configure Environment Variables

**Create DB Worker** (`apps/create-db-worker/.dev.vars`):

```env
INTEGRATION_TOKEN=your_prisma_integration_token
```

**Claim DB Worker** (`apps/claim-db-worker/.dev.vars`):

```env
INTEGRATION_TOKEN=your_prisma_integration_token
CLIENT_SECRET=your_oauth_client_secret
CLIENT_ID=your_oauth_client_id
POSTHOG_API_KEY=your_posthog_key
POSTHOG_API_HOST=your_posthog_host
```

#### 2. Start Workers

```bash
# Start Create DB Worker
cd apps/create-db-worker
npx wrangler dev

# Start Claim DB Worker (in another terminal)
cd apps/claim-db-worker
npx wrangler dev --port 9999
```

#### 3. Test CLI

```bash
# From the repository root
pnpm --filter create-db build
node packages/create-db/dist/cli.mjs
node packages/create-db/dist/cli.mjs --region us-east-1
node packages/create-db/dist/cli.mjs --interactive
```

### Testing

```bash
# From the repository root: build, typecheck and test every package
pnpm build
pnpm typecheck
pnpm test

# Test the CLI only
pnpm --filter create-db test
node packages/create-db/dist/cli.mjs --help
```

## Architecture

### Database Lifecycle

1. **Creation**: User runs CLI → Worker creates Prisma project → Returns connection string
2. **Usage**: User gets 72 hours to work with the database by default. A custom TTL such as `--ttl 1h` shortens this.
3. **Claiming**: User can claim ownership via OAuth (optional)
4. **Deletion**: Unclaimed databases are automatically deleted when their TTL ends. The default TTL is 72 hours.

### Rate Limiting

Both workers implement rate limiting:

- **Limit**: 100 requests per minute
- **Scope**: Global per worker
- **Configuration**: Managed via Cloudflare Rate Limit bindings

### Analytics

The system tracks usage via PostHog:

- Database creation events. `create_db:database_created` and `create_db:database_creation_failed` from the CLI carry `create-duration-ms` (the create request) and `total-duration-ms` (from the start of the process, so it includes any time spent answering prompts). The programmatic `create()` sends only the first
- The wait for a new database (`create_db:database_wait_finished`), sent by the CLI and `create()` when the wait ends, with the `project-id`, `wait-ms`, `wait-cap-ms` and `wait-outcome` (`ready`, `pending` when only the pooled connection string had not answered yet, `timeout`, `unreachable`, `unsupported`, or `interrupted` when the command or the caller of `create()` stopped the wait), and per connection string `direct-wait-*` and `pooled-wait-*`: outcome, milliseconds, attempts and the error code of the last failed attempt. It never carries a connection string, a host or a server message. `create_db:database_created` is still sent before the wait, so its durations do not include it. `create_db:cli_command_ran` has `has-no-wait-flag`
- Claim reminders (`create_db:claim_reminder_shown`), sent by the CLI when `create-db status` without a project ID prints a claim link, unless the service reports that link as ended, with the `project-id`, the `claim-state` (`unclaimed`, or `unknown` when the state could not be checked), `has-json-flag`, the command, the CLI version and the platform. Join it to `create_db:claim_successful` by `project-id` to count claims that followed a reminder. The reminder's claim link ends in `utm_content=reminder`, and the claim page passes that value on to sign-in
- Claim attempts and successes
- Claims of a replacement for an expired database (`create_db:claim_expired_recovered`)
- Claim page views sent from the browser itself (`create_db:claim_page_viewed_client`), to tell real visits from fetches
- One event per step of a claim, each with the claim's `project-id` (with its `proj_` prefix), so the steps join into a funnel by project: button clicked (`create_db:claim_button_clicked`, browser), sent to sign-in (`create_db:claim_sign_in_started`), back from sign-in (`create_db:claim_callback_received`), automatic second sign-in (`create_db:claim_sign_in_retried`), outcome (`create_db:claim_successful`, `create_db:claim_already_owned` or `create_db:claim_failed` with `failure-step` and, after a project check, `already-claimed`), success page viewed (`create_db:claim_success_page_viewed`, browser). Group by `project-id`, not by person: browser and server events have different distinct ids
- Databases created in the web interface (`create_db:web_database_created`, with the project id) and copies of the command on the home page (`create_db:command_copied`). Both carry the browser's anonymous id, as the page view event does, so they can be counted per landing URL
- Fetches of the agent guides (`create_db:agent_guide_fetched`), sent by the claim worker's middleware for each `GET` of `/llms.txt` or `/SKILL.md`, with the `path` and a `client-family` from a fixed list in `apps/claim-db-worker/lib/client-family.ts` (`gptbot`, `claude-user`, `curl`, `browser`, ...). The event has no User-Agent, no visitor id and not the caller's IP address (PostHog stores the address of the Worker that sent it), and every one has the same distinct id: count events, not persons. The family comes from a header the client chooses, so treat it as a claim. Send `create-db-check` in the User-Agent when you test these URLs, and leave the `check` family out of counts
- Error tracking
- Usage patterns

## Deployment

### Deploy Workers

```bash
# Deploy Create DB Worker
cd apps/create-db-worker
npx wrangler deploy

# Deploy Claim DB Worker
cd ../claim-db-worker
npx wrangler deploy
```

### Publish CLI Packages

The three CLIs share one version and are published by the Release workflow, not by hand:

```bash
# In your PR: describe the change for the CHANGELOG
pnpm changeset
```

When the PR is merged, the workflow opens a "chore(release): version packages" PR. Merging that PR publishes `create-db`, `create-pg` and `create-postgres` to npm.

## Configuration

### Worker Configuration

**Create DB Worker** (`create-db-worker/wrangler.jsonc`):

- Rate limiting: 100 requests/minute
- Workflow: Delete DB workflow for 72-hour deletion
- Analytics: Create DB dataset tracking

**Claim DB Worker** (`claim-db-worker/wrangler.jsonc`):

- Rate limiting: 100 requests/minute
- Assets: Static files for HTML templates
- Analytics: Create DB dataset tracking

### Environment Variables

| Variable               | Purpose                | Location             |
| ---------------------- | ---------------------- | -------------------- |
| `CREATE_DB_WORKER_URL` | Create worker endpoint | The environment of `create-db`; see [Environment Setup](#environment-setup) |
| `CLAIM_DB_WORKER_URL`  | Claim worker endpoint  | The environment of `create-db`; see [Environment Setup](#environment-setup) |
| `CREATE_DB_WAIT_MS`    | Longest wait for a new database to accept a connection, in milliseconds (default 30000); `0` skips the wait; more than 300000 (5 minutes) is treated as 300000 | The shell that runs `create-db` |
| `DO_NOT_TRACK`         | `1` turns the CLI's analytics events off | The environment of `create-db` |
| `INTEGRATION_TOKEN`    | Prisma API access      | Worker secrets       |
| `CLIENT_SECRET`        | OAuth secret           | Claim worker secrets |
| `CLIENT_ID`            | OAuth client ID        | Claim worker secrets |
| `POSTHOG_API_KEY`      | Analytics key          | Claim worker secrets |
| `POSTHOG_API_HOST`     | Analytics host         | Claim worker secrets |
| `FREEBUFF_CONVERSION_API_KEY` | Freebuff Ads server API key (`ingest` scope) | Create worker secrets |
| `PRISMA_FREEBUFF_BFCID` | Freebuff ad click id, set by Freebuff when it runs `create-db` from an ad | The shell that runs `create-db` |

### Freebuff ad conversions

A database created from a Freebuff ad can be credited to that ad when it is claimed.

1. Freebuff sets `PRISMA_FREEBUFF_BFCID` when it runs `create-db`. The CLI sends the click id in the body of the create request.
2. The Create DB Worker keeps it for that project in the `FreebuffClick` Durable Object. If the database is never claimed, it is deleted when the database expires.
3. After a successful claim, the Claim DB Worker calls the Create DB Worker through a service binding, and that worker reports `signup_completed` to Freebuff. Creating a database or opening a claim link reports nothing.
4. The Create DB Worker also remembers which workspace claimed the database, once Freebuff has accepted the report of the claim. That proves that the click id is real. It keeps the click id for 30 days from the creation, Freebuff's attribution window. When that workspace pays for the first time, Console calls `reportFreebuffSubscription` through a service binding, the worker reports `subscription_started`, and the click id is deleted. A payment made before the link exists is not reported: normally that is seconds after the claim, or up to about 2.6 hours if Freebuff is down.

`GET /freebuff/workspaces/<workspace id>` answers `{"freebuff": true}` for a workspace that claimed such a database. Console uses it at checkout to apply the Freebuff discount. The link between the workspace and its project has no end date.

Freebuff's claim button opens `https://create-db.prisma.io/claim?bfcid=<click id>`, because the click id is all it knows. The Claim DB Worker asks the Create DB Worker for the project of that click and redirects to its claim page, without the click id. The link works until the database expires. If one click created several databases, it opens the last one.

Apart from that incoming link, the click id is never put in a URL. The workers' code never logs it, but Cloudflare's request logs can include the URL of the incoming link. Without `FREEBUFF_CONVERSION_API_KEY` nothing is sent. A failed report never fails a database creation or a claim.

Set the key with `npx wrangler secret put FREEBUFF_CONVERSION_API_KEY` in `create-db-worker`. The two workers can be deployed in any order: until the Create DB Worker has the new code, the Claim DB Worker's call fails quietly and the claim still succeeds.

## API Reference

### Create DB Worker

#### `GET /health`

Health check endpoint.

**Response**:

```json
{
  "status": "ok",
  "service": "create-db",
  "timestamp": 1234567890
}
```

#### `GET /regions`

List available Prisma Postgres regions.

**Response**: Array of region objects from Prisma API

#### `POST /create`

Create a new database project.

**Request Body**:

```json
{
  "region": "us-east-1",
  "name": "my-project"
}
```

Optional: `ttlMs`, the lifetime in milliseconds (30 minutes to 72 hours, default 72 hours).

**Response**: Prisma API project creation response, plus `deletionDate`: the time the database is deleted unless it is claimed, in ISO 8601 UTC (`2026-10-30T12:48:58Z`). It is the time the delete workflow is scheduled for.

### Claim DB Worker

#### `GET /claim?projectID=<id>`

Show claim page for a specific project.

#### `GET /auth/callback`

OAuth callback handler for Prisma authentication.

## Project Structure

```
create-db/
├── apps/
│   ├── create-db-worker/     # Database creation worker (Cloudflare)
│   ├── claim-db-worker/      # Claim flow and web interface (Cloudflare)
│   └── schema-api-routes/
├── packages/
│   ├── create-db/            # Main CLI and library (src/, __tests__/)
│   ├── create-pg/            # CLI alias package
│   └── create-postgres/      # CLI alias package
├── .changeset/               # Pending release notes
├── package.json              # Monorepo configuration
└── pnpm-workspace.yaml       # Workspace definition
```

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Test locally with the development setup
5. Submit a pull request

### Development Workflow

1. **Local Testing**: Use `wrangler dev` for worker development
2. **CLI Testing**: Test changes in the `create-db` package
3. **Versioning**: Use changesets for version management
4. **Deployment**: Deploy workers and publish packages as needed
