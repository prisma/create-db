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

If your app needs a new database, paste this into a private chat with your coding agent.

```text
Run npx create-db@latest --json once to create a temporary Postgres database for this app.
Reuse this database. After a run that succeeded, running the command again creates a different one.
If the command is stopped before it prints a result, run it again in the same folder: you can get the same database.
Save connectionString as DATABASE_URL in .env, and keep that file out of version control.
Follow the finalStep in the output, including any question for me.
Show me the claim URL and exact deletion time it prints.
Remind me to keep it with a free Prisma account before I share or deploy the app.
Keep the connection string and raw JSON out of chat and logs.
```

To keep the database, open the link and claim it with a free Prisma account before the deadline. If you plan to share or deploy the app, claim the database first.

### Instructions for agents and scripts

- Run `npx create-db@latest --json` and read the one JSON object on stdout.
- Give the user the full `claimUrl` and exact UTC `deletionDate` in your private final reply. Keep the connection string out of chat and logs.
- If the output has `needsUserDecision`, ask its question in your final reply and do what it says. Without that field, the claim URL is the way to keep the database. See [Keep a database by email](#keep-a-database-by-email).
- Create one database per task and reuse it; don't run the command again to retry a later step.
- Pass `--user-agent <agent>/<version>` only when you create a database, never with `claim`.
- If `success` is `false`, do what `hint` says. If the command was killed before it printed a result, run it again in the same folder, within an hour of the first run. [Running the command again](#running-the-command-again) says when you get the same database.
- The command returns once the direct connection works, so you can connect with `connectionString` right away. The pooled connection can need up to 20 more seconds. Check the field for the connection string you use: `ready` for `connectionString`, `pooledReady` for `pooledConnectionString`. If it is `false`, the database exists but that connection string had not answered yet: try it again for up to 30 seconds, and don't create another database. See [Waiting for the database](#waiting-for-the-database).
- If a time limit stops the command during the wait (SIGTERM or SIGINT), the complete result is still on stdout and in the env file, and the exit code is 143 or 130. If the env file could not be written, the exit code is 1, and stdout still has the result. Use that result; don't run the command again.
- `--env .env` writes `DATABASE_URL`, `DATABASE_URL_POOLED`, `CLAIM_URL` and `DATABASE_EXPIRES_AT`, the UTC deletion time. If `connectionString` is null, the CLI still writes `CLAIM_URL` and `DATABASE_EXPIRES_AT` but keeps any existing `DATABASE_URL`. That URL can belong to another database. Do not use it for this one.
- `connectionString` (and `DATABASE_URL`) is a Postgres connection string, `postgresql://…`, for Prisma ORM, `psql` or any Postgres driver: the direct endpoint, or the pooled one if the service returns no direct endpoint.
- `pooledConnectionString` (and `DATABASE_URL_POOLED`) is the pooled connection string. Use it in the app at runtime, and `connectionString` for migrations and Prisma Studio. See [Pooled and direct connection strings](#pooled-and-direct-connection-strings).

## CLI Usage

### Commands

```bash
npx create-db            # Create a new database (default command)
npx create-db create     # The same, with the command named
npx create-db regions    # List available regions
```

When you pipe or redirect stdout, run in CI, or use a recognized coding agent,
the default command prints plain lines with the connection string, the pooled
connection string, claim URL and UTC deletion time. Use `--json` for structured
output. Set `NO_COLOR` to turn off terminal colors.

```text
$ npx create-db --ttl 2h
Connection string: postgresql://user:pass@host:5432/postgres?sslmode=require
Pooled (use in your app): postgresql://user:pass@pooled-host:5432/postgres?sslmode=require
Claim URL (give this to the user to keep the database): https://create-db.prisma.io/claim?projectID=...
Deleted at: 2026-10-30T12:48:58Z (in 2 h) unless claimed
```

The deletion time is printed as ISO 8601 UTC, such as `2026-10-30T12:48:58Z`,
in every locale and time zone, with a hint of how long that is from now. When
the service returns the time it has scheduled the deletion for, that is the
time printed. A question to the user, the `userMessage` next to it and the
answer to `claim --email` give it in words, such as `30 October 2026, 12:48 UTC`.

### Pooled and direct connection strings

A Prisma Postgres database has two connection strings, and `create-db` returns both:

| | Use it for | Plain output | `--json` and `create()` | `--env` |
|---|---|---|---|---|
| Pooled | Your app at runtime: API handlers and serverless functions | `Pooled (use in your app):` | `pooledConnectionString` | `DATABASE_URL_POOLED` |
| Direct | Migrations (`prisma migrate deploy`, `prisma db push`), Prisma Studio, `pg_dump` | `Connection string:` | `connectionString` | `DATABASE_URL` |

The pooler runs in transaction mode, so work that needs one session, such as migrations or `LISTEN` / `NOTIFY`, goes over the direct connection. See [Connection pooling](https://www.prisma.io/docs/postgres/database/connection-pooling) for the details.

`connectionString` and `DATABASE_URL` are the same as before: the direct connection string, or the pooled one if the service returns no direct endpoint. The pooled line, `pooledConnectionString` and `DATABASE_URL_POOLED` are there when the service returns a pooled endpoint next to the direct one. Otherwise they are left out, and the database is still created. `--quiet` and `--copy` use `connectionString` only; use `--json` or `--env` to get the pooled one in a script.

### Waiting for the database

A new database turns connections away for its first seconds: the create service answers before the database accepts connections. So `create-db` waits until the direct connection string has accepted a connection and answered a query (`SELECT 1`), and only then prints the result. You can connect with it as soon as the command returns.

- The pooled connection string is checked at the same time. Once the direct one has answered, it gets one more second, and then the command returns without it. In 19 creates measured on 2026-12-29, the direct connection string answered within about 5 seconds. The pooled one answered within a second of it in 14 of them and took 15 to 18 seconds in the other 5.
- When the pooled connection string has not answered yet, the result has `"ready": true` and `"pooledReady": false`, a `pooled_not_ready` entry in `warnings`, and a line on stderr that says so. Retry it for up to 30 seconds, or use the direct one until then. The exit code is 0.
- The wait never fails the command. If the direct connection string has not answered after 30 seconds, the result is printed as usual and the exit code is 0. One line on stderr says so, and the JSON output has a `database_not_ready` entry in `warnings` and `"ready": false`. The database exists: try the connection again after a few seconds instead of creating another one.
- If this machine cannot reach the database host at all, for example because the network blocks port 5432, the wait stops after two attempts. The warning is then `database_unreachable` and names the host and the error code.
- Stopping the command during the wait does not lose the database. On Ctrl+C (SIGINT) or SIGTERM, for example when a tool's time limit ends the command, the wait stops at once and the result is printed, and the env file written, as usual. The warning is `database_wait_interrupted`, and `ready` or `pooledReady` is `false` for a connection string that had not answered yet. The command then exits with code 130 for SIGINT or 143 for SIGTERM, the codes a shell reports for a command ended by that signal. If the `--env` file can't be written, the exit code is 1 instead, and the result is still printed. `--copy` and `--open` are not run. Before the create request has answered, a signal is handled as without the wait: outside a terminal it ends the command with no output. SIGKILL cannot be handled, so it always ends the command with no output. After either, see [Running the command again](#running-the-command-again).
- `--no-wait` skips the wait: the command returns as soon as the database is created, and the output has no `ready` field. `CREATE_DB_WAIT_MS=0` in the environment does the same, for a setup where you can't change the flags. Any other whole number of milliseconds replaces the 30-second limit, up to 300000 (5 minutes): a larger value is treated as 300000.
- In a terminal the spinner shows "Waiting for the database to accept connections..." during the wait. The plain, `--quiet` and `--env` output on stdout is the same with and without the wait.

The check uses the same host, port, TLS and login as your app will, with Node's built-in modules and no database driver.

### Running the command again

After a run that succeeded, the command creates another database. After a run that failed or was stopped, such as one that was killed, lost the answer of the service or could not write the `--env` file, the next run **in the same folder, within an hour of the first one,** gives you the same database, if the service has it and the first run could save a key for it (see below):

- You get the same project, claim URL and deletion time, with a new connection string. The first connection string keeps working.
- The JSON output has `"reused": true`. The other modes say it in one line on stderr.
- Without `--region` and `--ttl`, the values of the first run are used. If you pass different ones, you get a new database.
- If the database was claimed or deleted in the meantime, or five new connection strings were asked for, you get a new database.
- A run that starts while another one is still going gets a database of its own.
- After a run that was killed on another machine or container that shares the cache folder, or by a restart of this one, wait until 10 minutes after it started. Before that, you can get a new database.

For this, the command saves a random key before the create request and deletes it when the run succeeds. The key is in a file that only your user can read, in `create-db` in your cache folder: `$XDG_CACHE_HOME` or `~/.cache` on Linux, `~/Library/Caches` on macOS, `%LOCALAPPDATA%` on Windows. If the file can't be written, the create works as usual, and another run creates another database. The same goes for a create service that does not support such keys.

**Your own key:** in a sandbox that loses the cache folder between runs, pass a key yourself. With the same key you can get the same database again, also after a run that succeeded, and nothing is saved. Run the first line once, and keep the file out of git:

```bash
(umask 077; uuidgen > .create-db-key)
CREATE_DB_IDEMPOTENCY_KEY="$(cat .create-db-key)" npx create-db --region us-east-1
```

- The key is a password: whoever has it can get a connection string for the database. Use the output of `uuidgen`, never a value that you or an agent made up, and keep it out of logs. Only version 4 UUIDs are accepted.
- Set `CREATE_DB_IDEMPOTENCY_KEY` in the environment. It is not read from `.env`. An empty value is an error, not the same as no key. `--idempotency-key <uuid>` does the same, but other users of the machine can see the arguments of a running command.
- Pass the same `--region` and `--ttl` each time: with other values the service can refuse the key. Without `--region`, the nearest region is used, and that can change.
- Use a new key once the database was claimed or deleted, or after five new connection strings.

Behind an HTTP proxy, set `NODE_USE_ENV_PROXY=1` (Node.js 22.21+ or 24+): Node.js does not use `HTTP_PROXY` and `HTTPS_PROXY` by itself. Set all of them in the environment of the command: in `.env` they have no effect. The check that waits for the database does not go through the proxy.

`--interactive` needs a terminal for input and for the region picker. The picker
uses stdout by default and stderr with `--json`. In CI or an agent, use
`--region <id>` instead. Run `create-db regions` to list the IDs.

### Options

| Flag | Alias | Description |
|------|-------|-------------|
| `--region <region>` | `-r` | AWS region for the database |
| `--interactive` | `-i` | Interactive mode to select a region |
| `--json` | `-j` | Output machine-readable JSON |
| `--env <path>` | `-e` | Write DATABASE_URL, DATABASE_URL_POOLED, CLAIM_URL and DATABASE_EXPIRES_AT to specified .env file |
| `--ttl <duration>` | `-t` | Custom database TTL (`30m`, `1h` ... `72h`) |
| `--copy` | `-c` | Copy connection string to clipboard (`connectionString`) |
| `--quiet` | `-q` | Output only the connection string, `connectionString` (the claim URL goes to stderr) |
| `--open` | `-o` | Open claim URL in browser |
| `--user-agent <agent>/<version>` | `-u` | Identify the calling tool. The label appears in the claim URL. Omit secrets and personal data. |
| `--no-wait` | | Return as soon as the database is created, without waiting until it accepts a connection |
| `--no-telemetry` | | Send no analytics events; see [Telemetry](#telemetry) |
| `--idempotency-key <uuid>` | | Your own key, to get the same database again; see [Running the command again](#running-the-command-again) |
| `--help` | `-h` | Show help message |
| `--version` | | Show version |

### Available Regions

- `ap-southeast-1` - Asia Pacific (Singapore)
- `ap-northeast-1` - Asia Pacific (Tokyo)
- `eu-central-1` - Europe (Frankfurt)
- `eu-west-3` - Europe (Paris)
- `us-east-1` - US East (N. Virginia)
- `us-west-1` - US West (N. California)

Without `--region`, the create service picks the region closest to where your request comes from. No other service is asked for your location. If the place is unknown, the region is `us-east-1`.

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

# Return right after the create, without waiting for the database to accept a connection
npx create-db --no-wait

# Send no analytics events
npx create-db --no-telemetry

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
  "readFirst": "Only connectionString and pooledConnectionString are secret. Every other field, including claimUrl, is safe to read and is meant for you and the user. Read userMessage, nextStep and finalStep before you go on.",
  "success": true,
  "connectionString": "postgresql://user:pass@host:5432/postgres?sslmode=require",
  "pooledConnectionString": "postgresql://user:pass@pooled-host:5432/postgres?sslmode=require",
  "ready": true,
  "pooledReady": true,
  "claimUrl": "https://create-db.prisma.io/claim?projectID=...",
  "deletionDate": "2026-10-30T12:48:58Z",
  "region": "us-east-1",
  "name": "2026-10-27T12:48:56.000Z",
  "projectId": "proj_...",
  "agentGuidance": "Optional Prisma skills: npx skills add prisma/skills | After claiming, deploy your app to Prisma Compute: https://www.prisma.io/docs/compute",
  "userMessage": "Your Prisma Postgres database is ready: free, no account needed. To keep it, claim it for free with a Prisma account (no card): https://create-db.prisma.io/claim?projectID=... . Unclaimed, it is deleted on 2026-10-30T12:48:58Z (72 h after creation). Claim it before you deploy or share an app that uses it.",
  "nextStep": "Show the user userMessage word for word in a private reply. Do not paste the connection string or password into chat. Use pooledConnectionString in the app at runtime, and connectionString, the direct connection, for migrations and Prisma Studio. Ask the user to claim the database for free before deploying or sharing the app. Otherwise it will be deleted at 2026-10-30T12:48:58Z. Send them the full claim URL https://create-db.prisma.io/claim?projectID=...",
  "finalStep": "When your task is done, repeat the claim URL and exact UTC deletion time in your private final message. Do not paste the connection string or password into chat. Include both lines exactly.\nClaim this database for free with a Prisma account before 2026-10-30T12:48:58Z or it will be deleted.\nhttps://create-db.prisma.io/claim?projectID=..."
}
```

`pooledConnectionString` is the pooled connection string, for the app at runtime; `connectionString` is then the direct one, for migrations and Prisma Studio. When the service returns no pooled endpoint next to the direct one, the object has no `pooledConnectionString` key and `nextStep` has no sentence about it.

`ready` says whether `connectionString` accepted a connection and answered a query before the command returned, and `pooledReady` says the same for `pooledConnectionString`. `true` means you can connect now. `false` means it had not answered when the wait ended; the object then also has a warning (see below). `pooledReady` can be `false` next to `"ready": true`, because the command does not wait for the pooled connection once the direct one works. `pooledReady` is there only next to a `pooledConnectionString`. With `--no-wait` the object has neither key. See [Waiting for the database](#waiting-for-the-database).

`"reused": true` is there only when an earlier run created the database; see [Running the command again](#running-the-command-again).

`deletionDate` is ISO 8601 UTC to the second: the time the service has scheduled the deletion for. An older service returns none, and the CLI then counts the lifetime from its own clock.

`userMessage`, `nextStep` and `finalStep` are for agents and scripts that run `create-db` for someone else: the database is deleted at `deletionDate` unless that person opens `claimUrl` and claims it. They are repeated later, when "in 72 h" would no longer be true. So `userMessage` gives the UTC time with the lifetime counted from creation, such as "(72 h after creation)" or "(2 h after creation)" with `--ttl 2h`, unless an earlier run created the database, and `nextStep` and `finalStep` give the UTC time alone. With `needsUserDecision`, the time is in there and in `userMessage`.

| Field | When to use it |
|-------|----------------|
| `readFirst` | Which fields are secret. The other fields can be read and shown to the user. |
| `needsUserDecision` | Only when the service offers it, and never in CI: a `question` for the user, `why` and `howToAsk`, and what to run `ifYes` and `ifNo`. `finalStep` then only points to this question, and `nextStep` is only about the connection strings. |
| `agentGuidance` | Optional Prisma skills and app hosting on Prisma Compute. Claim the database before deploying. |
| `userMessage` | A sentence to show the user as is, with the claim URL and the deletion time. |
| `nextStep` | Show `userMessage` privately. Keep database credentials out of chat. With a `pooledConnectionString`, which connection string to use for what, and to retry the pooled one if it is not ready yet. When `ready` is `false`, it says that the connection is not confirmed, and `userMessage` says "was created" instead of "is ready". |
| `finalStep` | Include the full claim URL and exact UTC deletion time in the private final reply. For half of the databases it also asks whether to keep the database, and says how to open the claim page on a yes. |

The JSON contains the database password in `connectionString` and `pooledConnectionString` when a connection is available. Keep the JSON out of logs and public files. Only share the claim URL with the person who requested the database.

Add `--env <path>` to also write `DATABASE_URL`, `DATABASE_URL_POOLED`, `CLAIM_URL` and `DATABASE_EXPIRES_AT` to that file. If `connectionString` is null, the CLI writes the new `CLAIM_URL` and `DATABASE_EXPIRES_AT` and leaves any existing `DATABASE_URL` unchanged. An empty path, or one in a folder that doesn't exist, is an error before anything is created. If the write fails later, the JSON is still printed and the command exits with code 1.

With `--env`, the object also has `envFile`, once the file is written. It has key names only, never values. `written` lists every key that got a value from this run, and `replaced` the ones of them that had another value there, which is now gone:

```json
"envFile": {
  "path": ".env",
  "written": ["DATABASE_URL", "DATABASE_URL_POOLED", "CLAIM_URL", "DATABASE_EXPIRES_AT"],
  "replaced": ["DATABASE_URL"]
}
```

`--copy` and `--open` also work with `--json`. If the clipboard or the browser can't be used, the database still exists, so the command exits with code 0 and the object lists what failed in `warnings`:

```json
"warnings": [
  {
    "code": "clipboard_unavailable",
    "message": "Could not copy the connection string to the clipboard. The database was created; use connectionString from the JSON output."
  }
]
```

`code` is `clipboard_unavailable` or `browser_open_failed`. There is no `warnings` key when nothing failed. Each warning is also one line on stderr. A clipboard or browser command that has not returned after 5 seconds is stopped and reported the same way. Without `--json`, the same failures print the warning line on stderr and the exit code is also 0.

The same `warnings` list says when a connection string had not answered by the end of the wait. The command still exits with code 0, and `ready` or `pooledReady` is `false`:

```json
"ready": false,
"warnings": [
  {
    "code": "database_not_ready",
    "message": "The database was created but did not accept a connection within 30 s. It may need a few more seconds: retry the connection instead of creating another database."
  }
]
```

| `code` | When | What to do |
|--------|------|------------|
| `pooled_not_ready` | The direct connection string works and the pooled one does not yet. New databases do this in about 1 of 4 creates. | Retry the pooled connection string for up to 30 seconds, or use the direct one until then. Don't create another database. |
| `database_not_ready` | The database did not answer within the limit of the wait. | Try the connection again after a few seconds. Don't create another database. |
| `database_unreachable` | This machine could not open a connection to the database host. The message names the host and the error code. | Check that the network allows outgoing connections to port 5432, or connect from one that does. |
| `database_wait_interrupted` | The command was stopped during the wait, with Ctrl+C (SIGINT) or SIGTERM, before a connection string had answered. The result is complete; the exit code is 130 or 143, not 0. | Use the result. Try the connection again after a few seconds. Don't create another database. |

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

When using `--env`, the following variables are written to the specified file. If the file already has `DATABASE_URL`, `DATABASE_URL_POOLED`, `CLAIM_URL` or `DATABASE_EXPIRES_AT`, that line gets the new value in place, and any later duplicate of the key is removed; keys it lacks are appended. Other lines are left unchanged, except the comment of `create-db` above them. When another value was replaced, the CLI names its key: in the `Wrote ...` line, or on stderr with `--json` and `--quiet`.

```env
DATABASE_URL="postgresql://user:pass@host:5432/postgres?sslmode=require"
DATABASE_URL_POOLED="postgresql://user:pass@pooled-host:5432/postgres?sslmode=require"
CLAIM_URL="https://create-db.prisma.io/claim?projectID=..."
DATABASE_EXPIRES_AT="2026-10-30T12:48:58Z"
```

`DATABASE_URL` is the direct connection string, for migrations and Prisma Studio (the pooled one if the service returns no direct endpoint). `DATABASE_URL_POOLED` is the pooled one, for the app at runtime: the same two names the Prisma Postgres integration for Vercel sets. If the service returns no pooled connection string, no `DATABASE_URL_POOLED` is written. A `DATABASE_URL_POOLED` line the file already has is then left unchanged. Next to a new `DATABASE_URL`, the CLI says on stderr that it can be for another database.

`DATABASE_EXPIRES_AT` is when the database is deleted unless it is claimed, in ISO 8601 UTC: the same value as `deletionDate` in the JSON output. Claiming the database keeps it, and the line then no longer applies. [Keeping it by email](#keep-a-database-by-email) moves the date, but the file isn't changed: `create-db status` asks the service for the new one. The time in the file stays the deadline for opening `CLAIM_URL`. If the CLI kept an existing `DATABASE_URL` because no connection string was returned, it is not the deadline of that `DATABASE_URL`.

The CLI also prints the claim URL and deletion time, so the person running it can claim the database before it is deleted:

```text
$ npx create-db --env .env --ttl 2h
Wrote DATABASE_URL, DATABASE_URL_POOLED, CLAIM_URL and DATABASE_EXPIRES_AT to .env
Keep your database for free: https://create-db.prisma.io/claim?projectID=... . Deleted on 2026-10-30T12:48:58Z (in 2 h) if not claimed.
```

### JSON errors

With `--json`, a failed command exits with code 1 and prints one JSON object on stdout. Interactive prompts go to stderr. Check the exit code as well as `success`.

An empty path for `--env`, or one in a folder that doesn't exist, is an `invalid_flag` error, and no database is created. If the write fails only after the database was created, for example on a full disk, stdout still contains the JSON object, and the file error goes to stderr. With `success: true`, save the returned values yourself; you don't need to run the command again.

If the service created a project without a connection string, use the claim URL to claim that project and get it there. `hint` in the JSON error, or a warning on stderr without `--json`, says what running the command again does. Without `--json`, the exit code can be 0. With `--env`, the CLI writes the new `CLAIM_URL` and `DATABASE_EXPIRES_AT` and keeps an existing `DATABASE_URL`, which can belong to another database.

Without `--json`, a failed create request prints the message and the hint on stderr. In a terminal, the message can be on stdout instead.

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
| `invalid_flag` | `false` | A wrong flag, argument or `--env` path, or flags that don't go together |
| `invalid_project_id` | `false` | The project ID given to `status` or `claim` is not valid |
| `no_claim_url` | `false` | `status` without a project ID found no env file, or no usable `CLAIM_URL` in it |
| `invalid_region` | `false` | An unknown or unavailable `--region` |
| `invalid_ttl` | `false` | A `--ttl` outside `30m` or `1h` to `72h` |
| `invalid_idempotency_key` | `false` | `--idempotency-key` or `CREATE_DB_IDEMPOTENCY_KEY` is not a version 4 UUID |
| `idempotency_unsupported` | `false` | A key was given, and the create service does not support keys |
| `interactive_needs_tty` | `false` | `--interactive` without a terminal |
| `service_unreachable` | `true` | The Prisma Postgres API can't be reached, fails its health check or does not answer the first checks within 10 seconds (3 for `status`), or no answer to the create request came back. The message then says that a database may have been created, and `hint` says what running the command again does |
| `rate_limited` | `true` | Too many requests; `retryAfterSeconds` is included when the service says how long to wait |
| `api_error` | `true` when `hint` says to retry or to run the command again, otherwise `false` | The API refused the request or returned an unusable response |
| `no_connection_string` | `true` when running the command again can give the same database, otherwise `false` | The database was created without a connection string; `claimUrl`, `deletionDate` and `projectId` are included |
| `unexpected_error` | `false` | Anything else |

`claim` with `--email` or `--code` can also fail with these. When the `hint` names the claim link, `claimUrl` has it.

| `error` | `retryable` | When |
|---------|-------------|------|
| `not_available` | `false` | The service doesn't offer this now |
| `no_connection_string_found` | `false` | No Prisma Postgres connection string in the env file or the environment, under one of the names that are read. Or the file named with `--env` is missing or can't be read |
| `proof_failed` | `false` | The connection string belongs to another database, or the service has no record of this one. The service takes five at most, so with more databases in the files and the environment, `message` says that only the first five were tried |
| `invalid_email`, `invalid_code` | `false` | Not an address that can be used, or not six digits |
| `wrong_code` | `false` | Not the code from the email; `attemptsLeft` says how many tries are left |
| `code_expired` | `false` | The code is too old, or there were too many wrong ones. The button in the email still works |
| `database_gone` | `false` | The database was deleted, or it is already in an account |
| `account_unavailable` | `false` | Prisma can't use this address for an account |
| `workspace_limit` | `false` | Too many databases kept in 24 hours |
| `rate_limited` | `true` | Too many requests; `retryAfterSeconds` says how long to wait |
| `service_unreachable` | `true` | Prisma didn't answer. Run the same command again after `retryAfterSeconds` |
| `invalid_request` | `false` | The service couldn't read the request: the project ID is wrong, or this version of the command is too old |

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

if (!result.success) {
  throw new Error([result.error, result.message].filter(Boolean).join(": "));
}

const { connectionString, pooledConnectionString, claimUrl, deletionDate } = result;
```

`create()` rejects when the service can't be reached, so also catch errors.

`create()` resolves once the direct connection works, after 30 seconds at most, so you can connect with `connectionString` right away. `result.ready` is `true` when `connectionString` answered a query and `false` when it had not by the end of the wait. `result.pooledReady` says the same for `pooledConnectionString`, which can need up to 20 more seconds: when it is `false`, retry that connection before you treat it as an error. A database that is not ready in time is still a success: `create()` never fails because of the wait. Pass `wait: false` to get the result as soon as the database is created, without `ready`:

```typescript
const result = await create({ region: "us-east-1", wait: false });
```

To stop a wait that has started, pass an `AbortSignal`. When it aborts, `create()` resolves at once with the database it created, and `ready` (and `pooledReady`) is `false` for a connection string that had not answered yet. The signal stops only the wait: the create request is never cancelled, so a database is never created without being returned. `create()` itself listens for no process signal, so this is how an app stops the wait on its own shutdown:

```typescript
const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());

const result = await create({ region: "us-east-1", signal: controller.signal });
```

Handle errors privately. Keep raw service responses out of logs.

Give the database owner the `claimUrl` and `deletionDate` privately. Pass `pooledConnectionString` to your app's database client and use `connectionString`, the direct one, for migrations and Prisma Studio, without logging either. `pooledConnectionString` is undefined when the service returns no pooled endpoint; use `connectionString` then. If `connectionString` is null, the owner can claim the database and get credentials from Prisma Console.

#### Options

| Option | Type | Description |
|--------|------|-------------|
| `region` | `RegionId` | AWS region for the database (optional, defaults to `us-east-1`) |
| `userAgent` | `string` | Custom user agent string for tracking (optional) |
| `ttl` | `string` | TTL string (`30m`, `1h` ... `72h`) |
| `wait` | `boolean` | Wait until the direct connection works before resolving, for at most 30 seconds (optional, defaults to `true`) |
| `signal` | `AbortSignal` | Stops the wait when it aborts; the database is still returned, with `ready: false` if it had not answered (optional) |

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
  const { connectionString, claimUrl, deletionDate } = result;
}

if (isDatabaseError(result)) {
  // result is DatabaseError
  throw new Error([result.error, result.message].filter(Boolean).join(": "));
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
  connectionString: string | null; // direct (migrations, Prisma Studio); pooled if no direct endpoint is returned
  pooledConnectionString?: string; // pooled: the app at runtime
  ready?: boolean; // connectionString answered a query before create() resolved; false at the limit or when signal stopped the wait; absent with wait: false
  pooledReady?: boolean; // the same for pooledConnectionString
  claimUrl: string;
  deletionDate: string; // ISO 8601 UTC, e.g. "2026-10-30T12:48:58Z"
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
npx create-db status proj_abc123 --json   # {"success":true,"projectId":"...","state":"unclaimed","claimUrl":"...","deletionDate":"2026-10-30T12:48:58Z"}
npx create-db claim proj_abc123           # print the claim URL
npx create-db claim proj_abc123 --open    # open it in your browser
```

For an unclaimed database, both commands also give the deletion time when the service knows it: a line such as `Deleted at: 2026-10-30T12:48:58Z (in 1 h 59 min) unless claimed`, and `deletionDate` with `--json`. The UTC time is the service's, and the hint is counted on the service's clock (the `Date` header of its answer), so a wrong clock on your machine does not change either. The hint is left out when the time has passed. A database created before the service kept this time has no such line and no `deletionDate`.

`unclaimed` means the database is available to claim. `claimed_or_deleted` means the service could not find it among unclaimed databases. It may already be claimed, expired, or the project ID may be incorrect. When the service has a record of what happened, `status` and `claim` say it, and `--json` has `outcome`: `claimed` (open it in the Prisma Console) or `deleted` (create a new database). Without a record there is no `outcome`. Use `claim` to get the link and sign in to check. If the status service is unavailable, `claim` still gives you the link.

| Command | Exit code |
|---|---|
| `status`, database `unclaimed` or `claimed_or_deleted` | 0 |
| `status <projectId>`, state can't be read (service down, rate limited, unexpected answer) | 1 |
| `claim` without `--email` or `--code`, any state | 0 |
| either, invalid project ID or misconfigured `CLAIM_DB_WORKER_URL` | 1, no request made |

With `--json`, both commands report an invalid project ID or claim service URL with `success: false`, `error`, `message`, `retryable`, and `hint`.

If the status lookup fails, `status <projectId> --json` exits with code 1 and uses the same error format. The lookup error is `rate_limited`, `service_unreachable`, or `api_error`.

In that case, `claim --json` still exits with code 0 and returns `success: true`, `projectId`, and `claimUrl` without `state`. Success means the CLI generated a link. You still need to open it and sign in to claim the database.

### Keep a database by email

The service can offer a way to keep a database without leaving your terminal or your agent. The output of a create then has a question for you: `needsUserDecision` with `--json`, and a few lines of text when Claude Code, Cursor or Codex reads the plain output. Your agent asks if it may set up your account with your email address, or if it may open the page where you sign up. Nothing happens without your yes. When there is no such question, use the claim URL.

```bash
npx create-db claim proj_abc123 --email you@example.com   # Prisma emails you a code
npx create-db claim proj_abc123 --code 123456             # finish with that code
```

1. After `--email`, Prisma sends a 6-digit code and a button to this address, and the database stays for 30 days instead of being deleted at the first deletion time. The 30 days count from the first time you do this.
2. The code or the button moves the database into your free Prisma account. If you don't have one, it is created for you, and you accept the terms named in the email. The connection string stays the same.
3. If you do nothing, the database is deleted at the new time.

| Flag | Description |
|------|-------------|
| `--email <address>` | After a yes to the question in `needsUserDecision`: keep the database and email the user a code |
| `--code <code>` | Finish with the 6-digit code from that email. `123-456` and, in quotes, `"123 456"` work too |
| `--env <path>` | The .env file with the connection string. Default: `.env`, then `.env.local` in the current folder |
| `--json` | Output machine-readable JSON, for errors too |

The command shows the service that you have the connection string, without sending it. It looks for `DATABASE_URL`, `DATABASE_URL_POOLED`, `DIRECT_URL` and `POSTGRES_URL` in the env file and in the environment, and uses only those of a Prisma Postgres database. Never pass the connection string itself. Your env file isn't changed.

With `--json`, a success has `state`: `code_sent` (with the new `deletionDate`, `claimLinkEndsAt` and `codeExpiresAt`) or `kept`. The exit code is then 0, and 1 for every [error](#json-errors).

The claim URL of such a database still ends at the first deletion time. `status` and `claim` say so, and with `--json` they have `claimLinkEndsAt`, and `claimLinkEnded: true` with a `nextStep` once it has passed. After that, the button in the email still works, and `claim` with `--email` sends a new one. `claim --open` then opens nothing.

### Check the database of this folder

If you created the database with `--env`, `status` needs no project ID. It reads `CLAIM_URL` from `.env` in the current folder, or from the file you pass with `--env`:

```bash
npx create-db status                      # the database behind CLAIM_URL in .env
npx create-db status --env .env.local     # the same, from another file
npx create-db status --json               # {"success":true,"projectId":"...","state":"unclaimed","claimUrl":"...","deletionDate":"2026-10-30T12:48:58Z","remainingSeconds":7140}
```

```text
proj_abc123 is unclaimed.
Claim it for free, no card: https://create-db.prisma.io/claim?projectID=proj_abc123&utm_source=create-db&utm_medium=cli&utm_content=reminder
Deleted at: 2026-10-30T12:48:58Z (in 1 h 59 min) unless claimed
```

The output is the one of `status <projectId>`, with these differences:

- The deletion time is the service's when it sends one, else `DATABASE_EXPIRES_AT` from the file, counted on your machine's clock. With `--json`, `remainingSeconds` is the time left when the command ran. It is left out when the time has passed, or is further away than the database can live (a wrong clock).
- The claim link is built for the project ID in `CLAIM_URL` and ends in `utm_content=reminder`. Nothing else from the file is printed: `DATABASE_URL` is never printed.
- If the state can't be checked (service down, rate limited, unexpected answer), the command still exits with code 0 and prints the claim link and the time from the file. The first line then says that the live state could not be checked. With `--json` there is no `state`, and `warnings` holds an entry with the code `status_check_failed`, which is also a line on stderr.
- The time in the file is out of date once somebody has [kept the database by email](#keep-a-database-by-email). When the comment in the file says that the date can change and the service sends no time, the command prints a note instead of a deletion time. With `--json`, the note is an entry in `warnings` with the code `deletion_date_unknown`, and there is no `deletionDate`.

| Case | Exit code |
|---|---|
| A database was found: `unclaimed`, `claimed_or_deleted`, or state not checked | 0 |
| No env file, one that can't be read, no `CLAIM_URL` in it, or a `CLAIM_URL` without a valid project ID | 1, no request made |
| Misconfigured `CLAIM_DB_WORKER_URL` | 1, no request made |

When no database is found, the command prints one message and a hint on stderr. With `--json`, stdout has the error format above with `error: "no_claim_url"`.

## Telemetry

`create-db`, `create-db status`, `create-db claim` and `create()` send analytics events to Prisma: which flags were used, the region, how long the steps took and how they ended, how often the create request was repeated, which question a create printed for the user, whether `claim` was used with an email address or a code, the project ID, the CLI and Node.js versions, the operating system and CPU architecture, whether Claude Code, Cursor or Codex ran it, and the `--user-agent` label. Without `--user-agent`, the label is made of `PRISMA_ACTOR_NAME` and `PRISMA_ACTOR_PROJECT` when the `.env` file of the current folder has both. An event never has the connection string, the claim URL, or the email address and the code that you give to `claim`.

To turn the events off, pass `--no-telemetry` or set `DO_NOT_TRACK=1`, in the environment or in `.env`. `DO_NOT_TRACK=1` also covers `create()`. The names in `.env` are then not read. The create request itself is still sent, because the database is made from it.

## Next Steps

- Refer to the [Prisma Postgres documentation](https://www.prisma.io/docs/postgres/introduction/npx-create-db) for more details.
