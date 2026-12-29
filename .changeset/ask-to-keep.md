---
"create-db": minor
---

Test a question at the end of an agent's task: for half of new databases (split by project id) the `finalStep` of `--json` has the agent ask "Do you want to keep this database?" and, on a yes, open the claim page in the user's browser with `create-db claim <projectId> --open`. The claim URL and the deletion time are in both versions, and nothing else differs between the two. `create_db:database_created` records the version as `agent-question-variant`.

`--open` on Windows now opens the whole claim URL. Before, the URL was cut at its first `&` and the command reported that the browser could not be opened. Windows does not say whether a browser opened, so the command now reports success there.

The `--json` output of a create starts with a new field, `readFirst`. It says that only the two connection strings are secret, because some agents hid every value to protect the password and never showed the claim URL.
