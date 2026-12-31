---
"create-db": minor
---

`create-db claim <projectId> --email <address>` keeps a database without a visit to the claim page. Prisma emails a 6-digit code and a button, and the database stays for 30 days. The button, or `create-db claim <projectId> --code <code>`, moves it into the user's free Prisma account. Both commands take `--json`, and `--env` names the file with the connection string.

The create service decides whether this is offered. If so, a new database comes with a question that the agent asks its user first: `needsUserDecision` with `--json`, and a few lines of text when Claude Code, Cursor or Codex reads the plain output. A yes runs the command, and without a yes nothing happens. If the service doesn't offer it, the output is the same as before, and `claim --email` answers `not_available` with the claim link.

`status` and `claim` say until when the claim link of such a database works: `claimLinkEndsAt`, and `claimLinkEnded` once it has passed. A time left of more than 72 hours is shown in days.
