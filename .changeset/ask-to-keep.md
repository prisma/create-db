---
"create-db": minor
---

Test a question at the end of an agent's task: for half of new databases (split by project id) the `finalStep` of `--json` has the agent ask "Do you want to keep this database?" and, on a yes, run `create-db claim <projectId> --open`, which opens the claim page in the user's browser. The claim URL and the deletion time are in both versions, and nothing else differs between the two. `create_db:database_created` records the version as `agent-question-variant`.

`create-db claim` now sends one `create_db:claim_command_ran` event per run, with the project ID, the state of the database and whether the browser opened, never the claim URL. Both events say in `agent` whether Claude Code (`claude`), Cursor (`cursor`) or Codex (`codex`) ran the command, or `none`. Turn them off with `--no-telemetry`, which `claim` now has too, or `DO_NOT_TRACK=1`.

`--open` on Windows now opens the whole claim URL. Before, the URL was cut at its first `&` and the command reported that the browser could not be opened. When the default browser is missing, the command says so.

The `--json` output of a create starts with a new field, `readFirst`. It says that only the connection strings are secret, because some agents hid every value to protect the password and never showed the claim URL.
