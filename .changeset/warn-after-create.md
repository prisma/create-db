---
"create-db": minor
---

Exit with code 0 when `--copy` or `--open` fails after the database was created, so a retry no longer creates a second database. The failure is a one-line warning on stderr, and the connection string, claim URL and deletion time are still printed. `--copy` and `--open` now also work with `--json`, where a failure is listed in `warnings` (`clipboard_unavailable`, `browser_open_failed`). A clipboard or browser command that has not returned after 5 seconds is stopped and reported as a warning.
