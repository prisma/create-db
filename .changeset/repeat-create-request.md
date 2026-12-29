---
"create-db": minor
---

When the answer to the create request is lost, the error now says so: a database may have been created, and running the command again gives you a new one. Before, it said that the API could not be reached.

The command can also repeat a create request without making a second database. It does this only when the create service says on `/health` that it knows `Idempotency-Key`. The service does not say so yet, so for now the command sends one request and no key, as before. `create()` is unchanged.
