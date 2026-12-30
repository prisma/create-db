---
"create-db": patch
---

`create-db claim` works without a project ID, like `status`: it uses the database behind `CLAIM_URL` in `.env`. When `--env` replaces the claim link of an earlier database, the CLI gives that link, so it isn't lost. The hint for a wrong `--ttl` says that leaving it out keeps the database for 72 hours.
