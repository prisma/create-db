---
"create-db": minor
---

When the answer to the create request is lost, the error now says so: a database may have been created, and `hint` says what running the command again does. Before, it said that the API could not be reached.

The command can also repeat a create request without making a second database. It does this only when the create service says on `/health` that it knows `Idempotency-Key`; otherwise it sends one request and no key, as before. It repeats at most twice, and never waits longer than 10 seconds for it. `create()` is unchanged.
