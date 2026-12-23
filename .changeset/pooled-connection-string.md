---
"create-db": minor
---

Return the pooled connection string next to the direct one. Use the pooled one in your app at runtime, and the direct one for migrations and Prisma Studio. The JSON output and the result of `create()` have a new `pooledConnectionString`, `--env` also writes `DATABASE_URL_POOLED`, and the default output has a new line, `Pooled (use in your app): <url>`, under the connection string. With `--json`, `nextStep` says which string is for what.

`connectionString`, `DATABASE_URL` and the output of `--quiet` and `--copy` are unchanged: they are the direct connection string, or the pooled one if the service returns no direct endpoint. If the service returns no pooled connection string, the new field, key and line are left out and every output is the same as before. In that case `--env` leaves a `DATABASE_URL_POOLED` the file already has unchanged and says so on stderr.
