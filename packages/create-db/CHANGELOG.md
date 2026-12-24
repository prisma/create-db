# create-db

## 1.11.0

### Minor Changes

- 07e4e14: `create-db status` and `create-db claim` now say whether a database was claimed or deleted, when the claim service has a record of it. Before, both cases read "may already be claimed or expired". With `--json`, `state` stays `claimed_or_deleted` and a new `outcome` is `claimed` or `deleted`. There is no `outcome` when the service has no record, for example for a database claimed before records were kept or a wrong project ID.
- 2fd9b06: `create-db` now returns once the new database accepts a connection. The create service answers a few seconds before the database does, so a client that connected right after the command returned could be turned away. The command and `create()` now wait until each connection string they return has accepted a connection and answered a query, for 30 seconds at most.

  The JSON output and the result of `create()` have a new `ready`, and a new `pooledReady` next to `pooledConnectionString`. The wait never fails the create: if a connection string has not answered after 30 seconds, the result is returned as before with exit code 0, its field is `false` (`ready` for `connectionString`, `pooledReady` for `pooledConnectionString`), and a warning on stderr (`database_not_ready` in the `warnings` of `--json`) says to try the connection again instead of creating another database. If the machine cannot reach the database host at all, the wait stops after two attempts with a `database_unreachable` warning.

  Stopping the command during the wait does not lose the database: on Ctrl+C (SIGINT) or SIGTERM the wait stops at once, the result is printed and the env file written as usual with a `database_wait_interrupted` warning and `false` in `ready` or `pooledReady`, and the command exits with 130 or 143. `--copy` and `--open` are not run then. `create()` takes a new `signal` (an `AbortSignal`) that stops the wait the same way and still returns the database.

  Skip the wait with `--no-wait`, `create({ wait: false })` or `CREATE_DB_WAIT_MS=0`. The output is then the same as before, without `ready`. No other field or line of the plain, `--quiet` and `--env` output on stdout changes, and neither does the exit code of a command that runs to its end. Any other whole number in `CREATE_DB_WAIT_MS` replaces the 30-second limit, up to 300000 (5 minutes). A new event, `create_db:database_wait_finished`, records how long the wait took and how it ended (`interrupted` when it was stopped).

## 1.10.0

### Minor Changes

- e047c14: Return the pooled connection string next to the direct one. Use the pooled one in your app at runtime, and the direct one for migrations and Prisma Studio. The JSON output and the result of `create()` have a new `pooledConnectionString`, `--env` also writes `DATABASE_URL_POOLED`, and the default output has a new line, `Pooled (use in your app): <url>`, under the connection string. With `--json`, `nextStep` says which string is for what.

  `connectionString`, `DATABASE_URL` and the output of `--quiet` and `--copy` are unchanged: they are the direct connection string, or the pooled one if the service returns no direct endpoint. If the service returns no pooled connection string, the new field, key and line are left out and every output is the same as before. In that case `--env` leaves a `DATABASE_URL_POOLED` the file already has unchanged and says so on stderr.

- f31585d: `create-db status` now works without a project ID. It reads `CLAIM_URL` from `.env` in the current folder, or from the file given with `--env`, and prints the state of that database, its claim link and its deletion time. The time is the service's when it sends one, else `DATABASE_EXPIRES_AT` from the file. `--json` also gives `remainingSeconds`. If the state can't be checked, the command still exits with code 0 and prints the link and the time from the file, with a `status_check_failed` warning. Without an env file it can read, or without a usable `CLAIM_URL` in it, it exits with code 1 and the new error `no_claim_url`. `DATABASE_URL` is never printed.

  Each reminder that prints a claim link sends one `create_db:claim_reminder_shown` event with the project ID, and the link ends in `utm_content=reminder`. `status <projectId>` works as before.

## 1.9.0

### Minor Changes

- fb76838: Print every deletion time as ISO 8601 UTC with a hint of how long is left, such as `2026-10-30T12:48:58Z (in 72 h)`, in every locale and time zone. The time is the one the service has scheduled the deletion for, when the service returns it. `--env` also writes `DATABASE_EXPIRES_AT`. `status` and `claim` show when an unclaimed database is deleted, when the service knows it.

  Three outputs change shape. `deletionDate` in the JSON output and in the result of `create()` is rounded up to the second and no longer has milliseconds (`2026-10-30T12:48:58Z`). The claim reminder of `--env` and `--quiet` now reads `<url> . Deleted on <time> (in 72 h) if not claimed.`. `userMessage` in the JSON output gives the UTC time with the lifetime, such as `(72 h after creation)`.

- 08b5635: Exit with code 0 when `--copy` or `--open` fails after the database was created, so a retry no longer creates a second database. The failure is a one-line warning on stderr, and the connection string, claim URL and deletion time are still printed. `--copy` and `--open` now also work with `--json`, where a failure is listed in `warnings` (`clipboard_unavailable`, `browser_open_failed`). A clipboard or browser command that has not returned after 5 seconds is stopped and reported as a warning.

### Patch Changes

- ee99f94: Print a short message and hint on stderr, with exit code 1, when a command without `--json` fails because the service can't be reached or a request to it fails. Before, `create-db --region <id>` and `create-db regions` printed the internal error with its stack trace in these cases. The output of a successful run is unchanged, and so is the output with `--json`, except that an error message no longer includes the user name and password of a URL.
- 020db37: Record how long a create takes: `create_db:database_created` and `create_db:database_creation_failed` now carry `create-duration-ms` and, from the CLI, `total-duration-ms`. The output is unchanged.

## 1.8.0

### Minor Changes

- 8ce37dc: Show optional Prisma skills and app deployment guidance after the claim reminder and in the new `agentGuidance` field on successful JSON creation.

### Patch Changes

- 0b0bfa9: Print the connection string, claim URL and UTC deletion time as plain text when output is redirected, in CI or under a coding agent. Reject `--interactive` before contacting the service when the region picker can't run. Use `--region <id>` to choose a region without a prompt.

## 1.7.1

### Patch Changes

- 6b2f4e0: Show the existing --user-agent option in help and explain how coding agents should share the claim link and exact deletion time.
- ec75bcf: Ask coding agents to give the user the full claim link and exact UTC deletion time privately and keep database passwords out of chat. The JSON fields for scripts are unchanged.

## 1.7.0

### Minor Changes

- 8a119d9: Add `create-db status <projectId>` and `create-db claim <projectId>`. `status` says whether a database is unclaimed, or already claimed or expired, with `--json` for agents. `claim` prints the claim URL, or opens it with `--open`, with the state when it can be read.

## 1.6.0

### Minor Changes

- aa861d7: With `--json`, a failed command exits with code 1 and prints one object on stdout. Errors include `error`, `message`, `retryable` and `hint`. Interactive prompts go to stderr.

  - `invalid_arguments` becomes `invalid_flag`, `invalid_region` or `invalid_ttl`.
  - `RATE_LIMIT_EXCEEDED` and `rate_limit_exceeded` become `rate_limited`, with `retryAfterSeconds` when the service supplies a retry time.
  - `invalid_json` becomes `api_error`. The CLI now rejects HTTP errors even when the response contains database credentials.
  - Network and region failures previously reported as `unexpected_error` now use `service_unreachable`, `api_error` or `invalid_region`. Failed health checks now return `service_unreachable` in JSON.
  - `--interactive` without a terminal returns `interactive_needs_tty`.
  - A created project without a connection string returns `no_connection_string` with its claim URL instead of `success: true`. Use that URL to recover the existing database. With `--env`, the CLI still writes the new `CLAIM_URL` and preserves an existing `DATABASE_URL`.

  If only the `--env` write fails, stdout still contains `success: true` with the connection string and claim URL. The CLI reports the file error on stderr and exits with code 1. The programmatic `create()` API is unchanged.

### Patch Changes

- 22704fe: Build the claim URL with `URL` and `URLSearchParams`, so a `--user-agent` with a space, `&` or `#` no longer breaks the query or cuts off `projectID`. Fix the README examples, add a "Use with coding agents" section, and refresh the create-pg and create-postgres READMEs.

## 1.5.3

### Patch Changes

- a8c08da: The claim message always shows the claim link first.
- eb7b845: `--env` now replaces an existing `DATABASE_URL` or `CLAIM_URL` in the file instead of adding a second one, removes duplicates left by earlier versions, and says when it replaced a value. Keys the file lacks are still appended, and other lines are left unchanged.

## 1.5.2

### Patch Changes

- 478aeb3: Return to the shell after creating a database. Follow the printed claim link later or use `--open` to open it immediately.

## 1.5.1

### Patch Changes

- 47b88ee: Test a second claim message: half of new databases (split by project id) show the deletion time first, then the claim URL, then "claiming is free, no card". `create_db:database_created` and `create_db:claim_successful` carry `claim-message-variant` (`a` or `b`).

## 1.5.0

### Minor Changes

- 7644314: Ask "Open the claim page in your browser? (Y/n)" after the database is created, when a person runs the command in a terminal (never in CI, with `--json`, `--quiet` or `--open`, or without a TTY). Add a `finalStep` field to the `--json` output that tells an agent to show the claim URL again at the end of its task. Record `platform`, `has-json-flag`, `cli-version` and `project-id` on the `create_db:database_created` event.

## 1.4.1

### Patch Changes

- 0c2dd5c: Send the Freebuff ad click id from `PRISMA_FREEBUFF_BFCID` with the create request, so a claimed database can be credited to the ad.

## 1.4.0

### Minor Changes

- 5111a47: Extend the claim window to 72 hours. Unclaimed databases are now deleted 72 hours after creation by default, and `--ttl` accepts values up to `72h`.

## 1.0.0

### Major Changes

- release: version 1

## 0.0.0-0.0.9-20250723085902

### Minor Changes

- Bump versions to 0.0.9

## 0.0.5

### Patch Changes

- e1631bc: docs: add READMEs for each repo

## 0.0.4

### Patch Changes

- 5bbb586: feat: update styles and migrate to v1 api

## 0.0.3

### Patch Changes

- fix: clearing change log versions
