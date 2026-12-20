# create-db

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
