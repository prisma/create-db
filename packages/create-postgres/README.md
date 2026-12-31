# create-postgres

`create-postgres` is an alias for [`create-db`](https://www.npmjs.com/package/create-db) - an open-source CLI tool and library that provisions [**temporary Prisma Postgres databases**](https://www.prisma.io/postgres?utm_source=create_db_npm_docs) with a single command.

Each database is available for **72 hours** by default. To keep the database permanently, you can **claim it for free** using the URL displayed in the output.

## Quick Start

```bash
npx create-postgres@latest
```

## CLI Usage

```bash
# Create database in auto-detected nearest region
npx create-postgres

# Create database in a specific region
npx create-postgres --region eu-west-3
npx create-postgres -r us-east-1

# Interactive region selection
npx create-postgres --interactive
npx create-postgres -i

# Output as JSON
npx create-postgres --json
npx create-postgres -j

# Write connection string to .env file
npx create-postgres --env .env
npx create-postgres -e .env.local

# List available regions
npx create-postgres regions
```

### Options

| Flag | Alias | Description |
|------|-------|-------------|
| `--region <region>` | `-r` | AWS region for the database |
| `--interactive` | `-i` | Interactive mode to select a region |
| `--json` | `-j` | Output machine-readable JSON |
| `--env <path>` | `-e` | Write DATABASE_URL, DATABASE_URL_POOLED, CLAIM_URL and DATABASE_EXPIRES_AT to specified .env file |
| `--ttl <duration>` | `-t` | Custom database TTL (`30m`, `1h` ... `72h`) |
| `--copy` | `-c` | Copy connection string to clipboard |
| `--quiet` | `-q` | Output only the connection string (the claim URL goes to stderr) |
| `--open` | `-o` | Open claim URL in browser |
| `--no-wait` | | Return as soon as the database is created, without waiting until it accepts a connection |
| `--help` | `-h` | Show help message |
| `--version` | | Show version |

## Use with coding agents

If your app needs a new database, paste this into a private chat with your coding agent.

```text
Run npx create-postgres@latest --json once to create a temporary Postgres database for this app.
Reuse this database. After a run that succeeded, running the command again creates a different one.
If the command is stopped before it prints a result, run it again in the same folder: you can get the same database.
Save connectionString as DATABASE_URL in .env, and keep that file out of version control.
Follow the finalStep in the output, including any question for me.
Show me the claim URL and exact deletion time it prints.
Remind me to keep it with a free Prisma account before I share or deploy the app.
Keep the connection string and raw JSON out of chat and logs.
```

To keep the database, open the link and claim it with a free Prisma account before the deadline. If you plan to share or deploy the app, claim the database first.

Agents should include the full `claimUrl` and exact UTC `deletionDate` in the private reply, ask the question in `needsUserDecision` if the output has one, and reuse the same database throughout the task. See [Use with coding agents](https://github.com/prisma/create-db/tree/main/packages/create-db#use-with-coding-agents) in the create-db README.

## Programmatic API

```typescript
import { create, regions } from "create-postgres";

// Create a database
const result = await create({ region: "us-east-1" });

if (!result.success) {
  throw new Error([result.error, result.message].filter(Boolean).join(": "));
}

const { connectionString, claimUrl, deletionDate } = result;

// List available regions
const availableRegions = await regions();
```

Handle errors privately. Keep raw service responses out of logs.

Give the database owner the `claimUrl` and `deletionDate` privately. Pass `connectionString` to your database client without logging it. If it’s null, the owner can claim the database and get credentials from Prisma Console.

## Aliases

You can also use:

```bash
npx create-db@latest
npx create-pg@latest
```

## Documentation

For full documentation, see the [create-db README](https://github.com/prisma/create-db/tree/main/packages/create-db#readme).
