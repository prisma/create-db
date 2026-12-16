---
"create-db": minor
"create-pg": minor
"create-postgres": minor
---

With `--json`, every failure now prints one JSON object with `error`, `message`, `retryable` and, when there is one, `hint`, and exits with code 1.

Changed `error` values in `--json` output:

- `invalid_arguments` is now one of three codes: `invalid_flag`, `invalid_region` or `invalid_ttl`.
- `RATE_LIMIT_EXCEEDED` and `rate_limit_exceeded` are now `rate_limited`, with `retryAfterSeconds` when the service sends a retry time.
- `invalid_json` (a response the CLI couldn't parse) is now `api_error`.

New: `service_unreachable` (was plain text on stderr), `interactive_needs_tty` (the region prompt used to be written to stdout) and `no_connection_string` (used to print `success: true` with a null `connectionString`). Output without `--json` and the `create()` API are unchanged.
