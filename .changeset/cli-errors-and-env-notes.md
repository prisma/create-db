---
"create-db": minor
---

`create-db` now works when the `.env` file of the current folder can't be read. Before, it stopped without creating a database.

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
