---
"create-db": minor
---

`--env` with a path that can't be written now fails before a database is created, with exit code 1 and a message that says why. With `--json` the error is `invalid_flag`. Before, the database was created first, so running the command again with a corrected path made a second one. A write that fails later, for example on a full disk, still prints the result and exits with code 1.

The `no_connection_string` error of `--json` now has `retryable: false`. The database exists in that case, and its `hint` already said that running the command again creates another one.
