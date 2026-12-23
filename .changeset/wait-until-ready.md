---
"create-db": minor
---

`create-db` now returns once the new database accepts a connection. The create service answers a few seconds before the database does, so a client that connected right after the command returned could be turned away. The command and `create()` now wait until each connection string they return has accepted a connection and answered a query, for 30 seconds at most.

The JSON output and the result of `create()` have a new `ready`, and a new `pooledReady` next to `pooledConnectionString`. The wait never fails the create: if a connection string has not answered after 30 seconds, the result is returned as before with exit code 0, its field is `false` (`ready` for `connectionString`, `pooledReady` for `pooledConnectionString`), and a warning on stderr (`database_not_ready` in the `warnings` of `--json`) says to try the connection again instead of creating another database. If the machine cannot reach the database host at all, the wait stops after two attempts with a `database_unreachable` warning.

Skip the wait with `--no-wait`, `create({ wait: false })` or `CREATE_DB_WAIT_MS=0`. The output is then the same as before, without `ready`. No other field, exit code or line of the plain, `--quiet` and `--env` output on stdout changes. A new event, `create_db:database_wait_finished`, records how long the wait took and how it ended.
