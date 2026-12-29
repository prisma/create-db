---
"create-db": minor
---

`create-db` and `create()` now return once the direct connection works, instead of waiting for the pooled one too. In about 1 of 4 creates the pooled connection needs about 15 seconds longer than the direct one, and the command waited 18 to 22 seconds for it.

The pooled connection gets one more second. If it has not answered by then, the result has `"ready": true` and `"pooledReady": false`. The CLI also prints a warning on stderr, and `--json` has a `pooled_not_ready` entry in `warnings` and says in `nextStep` to retry the pooled connection. An app that connects with `pooledConnectionString` right after a create should check `pooledReady`, or retry for up to 30 seconds.

`--no-wait`, `wait: false` and `CREATE_DB_WAIT_MS` work as before.
