---
"create-db": minor
"create-pg": minor
"create-postgres": minor
---

With `--json`, every failure now prints one JSON object with `error`, `message`, `retryable` and, when there is one, `hint`, and exits with code 1. Argument errors get `invalid_flag`, `invalid_region` or `invalid_ttl` instead of `invalid_arguments`. A service that can't be reached (`service_unreachable`), a rate limit (`rate_limited`, with `retryAfterSeconds`), API errors (`api_error`), `--interactive` without a terminal (`interactive_needs_tty`) and a database created without a connection string (`no_connection_string`, which used to print `success: true` with a null `connectionString`) are now JSON too.
