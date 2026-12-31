# create-postgres

## 1.12.1

### Patch Changes

- fb81f53: The prompts in the READMEs no longer say that running the command again always creates a different database. After a run that was stopped before it printed a result, running it again in the same folder can give the same one.
- Updated dependencies [4636513]
- Updated dependencies [4636513]
- Updated dependencies [fb81f53]
  - create-db@1.12.1

## 1.12.0

### Patch Changes

- Updated dependencies [88cb711]
- Updated dependencies [8c7dea6]
- Updated dependencies [8c7dea6]
- Updated dependencies [6c6d9ec]
- Updated dependencies [8c7dea6]
- Updated dependencies [44dfd99]
- Updated dependencies [8c7dea6]
- Updated dependencies [d6d4a17]
- Updated dependencies [a3eb4b9]
  - create-db@1.12.0

## 1.11.0

### Patch Changes

- Updated dependencies [07e4e14]
- Updated dependencies [2fd9b06]
  - create-db@1.11.0

## 1.10.0

### Patch Changes

- Updated dependencies [e047c14]
- Updated dependencies [f31585d]
  - create-db@1.10.0

## 1.9.0

### Patch Changes

- Updated dependencies [ee99f94]
- Updated dependencies [020db37]
- Updated dependencies [fb76838]
- Updated dependencies [08b5635]
  - create-db@1.9.0

## 1.8.0

### Patch Changes

- Updated dependencies [0b0bfa9]
- Updated dependencies [8ce37dc]
  - create-db@1.8.0

## 1.7.1

### Patch Changes

- Updated dependencies [6b2f4e0]
- Updated dependencies [ec75bcf]
  - create-db@1.7.1

## 1.7.0

### Minor Changes

- 8a119d9: Add `create-db status <projectId>` and `create-db claim <projectId>`. `status` says whether a database is unclaimed, or already claimed or expired, with `--json` for agents. `claim` prints the claim URL, or opens it with `--open`, with the state when it can be read.

### Patch Changes

- Updated dependencies [8a119d9]
  - create-db@1.7.0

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
- Updated dependencies [22704fe]
- Updated dependencies [aa861d7]
  - create-db@1.6.0

## 1.5.3

### Patch Changes

- Updated dependencies [a8c08da]
- Updated dependencies [eb7b845]
  - create-db@1.5.3

## 1.5.2

### Patch Changes

- Updated dependencies [478aeb3]
  - create-db@1.5.2

## 1.5.1

### Patch Changes

- 47b88ee: Test a second claim message: half of new databases (split by project id) show the deletion time first, then the claim URL, then "claiming is free, no card". `create_db:database_created` and `create_db:claim_successful` carry `claim-message-variant` (`a` or `b`).
- Updated dependencies [47b88ee]
  - create-db@1.5.1

## 1.5.0

### Minor Changes

- 7644314: Ask "Open the claim page in your browser? (Y/n)" after the database is created, when a person runs the command in a terminal (never in CI, with `--json`, `--quiet` or `--open`, or without a TTY). Add a `finalStep` field to the `--json` output that tells an agent to show the claim URL again at the end of its task. Record `platform`, `has-json-flag`, `cli-version` and `project-id` on the `create_db:database_created` event.

### Patch Changes

- Updated dependencies [7644314]
  - create-db@1.5.0

## 1.4.1

### Patch Changes

- 0c2dd5c: Send the Freebuff ad click id from `PRISMA_FREEBUFF_BFCID` with the create request, so a claimed database can be credited to the ad.
- Updated dependencies [0c2dd5c]
  - create-db@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [5111a47]
  - create-db@1.4.0

## 1.0.0

### Major Changes

- release: version 1

### Patch Changes

- Updated dependencies
  - create-db@1.0.0

## 0.0.0-0.0.9-20250723085902

### Minor Changes

- Bump versions to 0.0.9

### Patch Changes

- Updated dependencies
  - create-db@0.0.0-0.0.9-20250723085902

## 0.0.5

### Patch Changes

- e1631bc: docs: add READMEs for each repo
- Updated dependencies [e1631bc]
  - create-db@0.0.5

## 0.0.4

### Patch Changes

- 5bbb586: feat: update styles and migrate to v1 api
- Updated dependencies [5bbb586]
  - create-db@0.0.4

## 0.0.3

### Patch Changes

- fix: clearing change log versions
- Updated dependencies
  - create-db@0.0.3
