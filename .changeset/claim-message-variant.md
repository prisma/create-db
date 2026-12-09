---
"create-db": patch
"create-pg": patch
"create-postgres": patch
---

Test a second claim message: half of new databases (split by project id) show the deletion time first, then the claim URL, then "claiming is free, no card". `create_db:database_created` and `create_db:claim_successful` carry `claim-message-variant` (`a` or `b`).
