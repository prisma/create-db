---
"create-db": patch
---

Exit with code 0 when `--copy` or `--open` fails after the database was created, so a retry no longer creates a second database. The failure is a one-line warning on stderr, and the connection string, claim URL and deletion time are still printed. `--copy` and `--open` now also work with `--json`, where a failure is listed in `warnings` (`clipboard_unavailable`, `browser_open_failed`).
