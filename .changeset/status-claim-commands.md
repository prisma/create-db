---
"create-db": minor
"create-pg": minor
"create-postgres": minor
---

Add `create-db status <projectId>` and `create-db claim <projectId>`. `status` says whether a database is unclaimed, or already claimed or expired, with `--json` for agents. `claim` prints the claim URL, or opens it with `--open`, and says so instead when the database is already claimed or expired.
