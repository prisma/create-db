---
"create-db": patch
---

Record how long a create takes: `create_db:database_created` and `create_db:database_creation_failed` now carry `create-duration-ms` and, from the CLI, `total-duration-ms`. The output is unchanged.
