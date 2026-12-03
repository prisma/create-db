---
"create-db": minor
"create-pg": minor
"create-postgres": minor
---

Ask "Open the claim page in your browser? (Y/n)" after the database is created, when a person runs the command in a terminal (never in CI, with `--json`, `--quiet` or `--open`, or without a TTY). Add a `finalStep` field to the `--json` output that tells an agent to show the claim URL again at the end of its task. Record `platform`, `has-json-flag`, `cli-version` and `project-id` on the `create_db:database_created` event.
