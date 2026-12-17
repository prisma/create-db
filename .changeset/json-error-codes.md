---
"create-db": minor
"create-pg": minor
"create-postgres": minor
---

With `--json`, a failed command exits with code 1 and prints one object on stdout. Errors include `error`, `message`, `retryable` and `hint`. Interactive prompts go to stderr.

- `invalid_arguments` becomes `invalid_flag`, `invalid_region` or `invalid_ttl`.
- `RATE_LIMIT_EXCEEDED` and `rate_limit_exceeded` become `rate_limited`, with `retryAfterSeconds` when the service supplies a retry time.
- `invalid_json` becomes `api_error`. The CLI now rejects HTTP errors even when the response contains database credentials.
- Network and region failures previously reported as `unexpected_error` now use `service_unreachable`, `api_error` or `invalid_region`. Failed health checks now return `service_unreachable` in JSON.
- `--interactive` without a terminal returns `interactive_needs_tty`.
- A created project without a connection string returns `no_connection_string` with its claim URL instead of `success: true`. Use that URL to recover the existing database. With `--env`, the CLI still writes the new `CLAIM_URL` and preserves an existing `DATABASE_URL`.

If only the `--env` write fails, stdout still contains `success: true` with the connection string and claim URL. The CLI reports the file error on stderr and exits with code 1. The programmatic `create()` API is unchanged.
