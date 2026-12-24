---
"create-db": minor
---

`create-db status` and `create-db claim` now say whether a database was claimed or deleted, when the claim service has a record of it. Before, both cases read "may already be claimed or expired". With `--json`, `state` stays `claimed_or_deleted` and a new `outcome` is `claimed` or `deleted`. There is no `outcome` when the service has no record, for example for a database claimed before records were kept or a wrong project ID.
