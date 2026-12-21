---
"create-db": minor
---

Print every deletion time as ISO 8601 UTC with a hint of how long is left, such as `2026-10-30T12:48:58Z (in 72 h)`, in every locale and time zone. The time is the one the service has scheduled the deletion for, when the service returns it. `--env` also writes `DATABASE_EXPIRES_AT`. `status` and `claim` show when an unclaimed database is deleted, when the service knows it. `deletionDate` in the JSON output no longer has milliseconds.
