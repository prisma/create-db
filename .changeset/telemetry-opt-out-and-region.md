---
"create-db": minor
---

`--no-telemetry` and `DO_NOT_TRACK=1` turn the analytics events of `create-db` and `create-db status` off. `DO_NOT_TRACK=1` also covers `create()`. `PRISMA_ACTOR_NAME` and `PRISMA_ACTOR_PROJECT` in `.env` are then not read. The README lists what the events hold.

Without `--region`, the create service now picks the closest region from where the request comes from. The CLI no longer asks a third-party service for the location.

`CREATE_DB_WORKER_URL` and `CLAIM_DB_WORKER_URL` are now read only from the environment of the command, no longer from the `.env` file of the current folder. When they are set only there, a line on stderr says that they are not used.
