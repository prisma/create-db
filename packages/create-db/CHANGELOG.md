# create-db

## 1.12.1

### Patch Changes

- 4636513: `create-db claim` works without a project ID, like `status`: it uses the database behind `CLAIM_URL` in `.env`. When `--env` replaces the claim link of an earlier database, the CLI gives that link, so it isn't lost. The hint for a wrong `--ttl` says that leaving it out keeps the database for 72 hours.
- 4636513: A connection string given by mistake as the value of `--region` or `--ttl`, as an unknown flag or as a project ID is no longer repeated in the error.
- fb81f53: The prompts in the READMEs no longer say that running the command again always creates a different database. After a run that was stopped before it printed a result, running it again in the same folder can give the same one.

## 1.12.0

### Minor Changes

- 88cb711: Test a question at the end of an agent's task: for half of new databases (split by project id) the `finalStep` of `--json` has the agent ask "Do you want to keep this database?" and, on a yes, run `create-db claim <projectId> --open`, which opens the claim page in the user's browser. The claim URL and the deletion time are in both versions, and nothing else differs between the two. `create_db:database_created` records the version as `agent-question-variant`.

  `create-db claim` now sends one `create_db:claim_command_ran` event per run, with the project ID, the state of the database and whether the browser opened, never the claim URL. Both events say in `agent` whether Claude Code (`claude`), Cursor (`cursor`) or Codex (`codex`) ran the command, or `none`. Turn them off with `--no-telemetry`, which `claim` now has too, or `DO_NOT_TRACK=1`.

  `--open` on Windows now opens the whole claim URL. Before, the URL was cut at its first `&` and the command reported that the browser could not be opened. When the default browser is missing, the command says so.

  The `--json` output of a create starts with a new field, `readFirst`. It says that only the connection strings are secret, because some agents hid every value to protect the password and never showed the claim URL.

- 8c7dea6: `create-db` now works when the `.env` file of the current folder can't be read. Before, it stopped without creating a database.

  `--env` with `--json` or `--quiet` now says on stderr which existing keys had another value that it replaced. The `--json` output has a new field `envFile` with the path and the names of the written and replaced keys, never their values. It is there only when `--env` wrote a file.

  Errors say more about what to do:

  - A failed create prints the hint without `--json` too.
  - After an HTTP 408 on a create, or a 409 that can pass, the hint says to run the command again, and `retryable` in the `--json` error is `true`. Before, it said that the command would fail the same way. A success that the command can't use gets the same, when the service supports `Idempotency-Key`.
  - When the service accepts the connection but does not answer the first checks within 10 seconds, the command ends with `service_unreachable` instead of hanging.
  - A URL given by mistake as the `--env` file or the project ID, such as a connection string, is not repeated in the error.
  - When the service can't be reached and a proxy is set in the environment, the hint names `NODE_USE_ENV_PROXY=1`.
  - `create-db status` without a database in `.env` now suggests `--env <file>` before creating a new one.
  - `--env`, `--region` and `--user-agent` without a value say that the value is missing, and joined short flags such as `-cj` get a hint.
  - `create()` names the allowed `ttl` values.

  When the database did not answer during the wait, `userMessage` in the `--json` output says that it was created, not that it is ready, and `nextStep` says that the connection is not confirmed.

  When the service returns no connection string, the output without `--json` has a warning on stderr. The exit code is unchanged.

- 8c7dea6: `create-db` and `create()` no longer load the `.env` file of the current folder into their process, so what it sets for your app doesn't change how they run. `DO_NOT_TRACK` in `.env` still turns the analytics events off. `CREATE_DB_WAIT_MS`, `NO_COLOR` and `CI` now count only when the environment sets them. If a script relied on `import "create-db"` to load `.env`, load the file yourself, for example with `node --env-file=.env`.
- 6c6d9ec: `--env` with a path that can't be written now fails before a database is created, with exit code 1 and a message that says why. With `--json` the error is `invalid_flag`. Before, the database was created first, so running the command again with a corrected path made a second one. A write that fails later, for example on a full disk, still prints the result and exits with code 1.

  An empty path, such as `--env "$ENV_FILE"` with the variable unset, fails the same way. Before, the database was created, no file was written and the connection string was printed.

  The `no_connection_string` error of `--json` now has `retryable: false` when running the command again would create another database. The database exists in that case, and `hint` says how to get its connection string.

- 44dfd99: When the answer to the create request is lost, the error now says so: a database may have been created, and `hint` says what running the command again does. Before, it said that the API could not be reached.

  The command can also repeat a create request without making a second database. It does this only when the create service says on `/health` that it knows `Idempotency-Key`. It repeats at most twice, and never waits longer than 10 seconds for it. `create()` is unchanged.

- 8c7dea6: Running `create-db` again after a run that failed or was killed can now give the same database instead of another one. It can work in the same folder, within an hour of the first run, when the create service supports `Idempotency-Key`. The result then has `"reused": true` in the `--json` output, and a line on stderr in the other modes.

  For this, the command saves a random key in the user's cache folder before the create request, readable by that user only, and deletes it when the run succeeds. If it can't be saved, the create works as before.

  For sandboxes that lose the cache folder, `--idempotency-key <uuid>` and the environment variable `CREATE_DB_IDEMPOTENCY_KEY` take a key from the user. With the same key you can get the same database again, also after a run that succeeded. Pass the same `--region` and `--ttl` with it each time. The key is a password for the database, so use the output of `uuidgen`. The new `--json` errors are `invalid_idempotency_key` and `idempotency_unsupported`. `no_connection_string` has `retryable: true` when running the command again can give the same database.

  `create()` is unchanged.

- d6d4a17: `create-db` and `create()` now return once the direct connection works, instead of waiting for the pooled one too. In about 1 of 4 creates the pooled connection needs about 15 seconds longer than the direct one, and the command waited 18 to 22 seconds for it.

  The pooled connection gets one more second. If it has not answered by then, the result has `"ready": true` and `"pooledReady": false`. The CLI also prints a warning on stderr, and `--json` has a `pooled_not_ready` entry in `warnings` and says in `nextStep` to retry the pooled connection. An app that connects with `pooledConnectionString` right after a create should check `pooledReady`, or retry for up to 30 seconds.

  `--no-wait`, `wait: false` and `CREATE_DB_WAIT_MS` work as before.

- a3eb4b9: `--no-telemetry` and `DO_NOT_TRACK=1` turn the analytics events of `create-db` and `create-db status` off. `DO_NOT_TRACK=1` also covers `create()`. `PRISMA_ACTOR_NAME` and `PRISMA_ACTOR_PROJECT` in `.env` are then not read. The README lists what the events hold.

  Without `--region`, the create service now picks the closest region from where the request comes from. The CLI no longer asks a third-party service for the location.

  `CREATE_DB_WORKER_URL` and `CLAIM_DB_WORKER_URL` are now read only from the environment of the command, no longer from the `.env` file of the current folder. When they are set only there, a line on stderr says that they are not used.

### Patch Changes

- 8c7dea6: The prompts in the READMEs now ask the agent to save the connection string in `.env`, and to follow the `finalStep` in the output, including any question for you.

  The help says that `--user-agent` is only for creating a database, not for `claim`. After a wrong flag of `claim`, `regions` or `status`, `--json` names the help of that command. `create-db status --env` takes a file name that starts or ends with a space as it is.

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
