---
"create-db": minor
---

Running `create-db` again after a run that failed or was killed can now give the same database instead of another one. It works in the same folder, within an hour of the first run, when the create service supports `Idempotency-Key`. The result then has a new connection string, `"reused": true` in the `--json` output, and a line on stderr in the other modes.

For this, the command saves a random key in the user's cache folder before the create request, readable by that user only, and deletes it when the run succeeds. If it can't be saved, the create works as before.

For sandboxes that lose the cache folder, `--idempotency-key <uuid>` and the environment variable `CREATE_DB_IDEMPOTENCY_KEY` take a key from the user. With the same key you can get the same database again, also after a run that succeeded. Pass the same `--region` and `--ttl` with it each time. The key is a password for the database, so use the output of `uuidgen`. The new `--json` errors are `invalid_idempotency_key` and `idempotency_unsupported`. `no_connection_string` has `retryable: true` when running the command again can give the same database.

`create()` is unchanged.
