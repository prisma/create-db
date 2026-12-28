---
"create-db": minor
---

Test a question at the end of an agent's task: for half of new databases (split by project id) the `finalStep` of `--json` has the agent ask "Do you want to keep this database?" and, on a yes, open the claim page in the user's browser with `create-db claim <projectId> --open`. The claim URL and the deletion time are in both versions, and no other output changes. `create_db:database_created` records the version as `agent-question-variant`.

`--open` on Windows now opens the whole claim URL. Before, the URL was cut at its first `&` and the command reported that the browser could not be opened. Windows does not say whether a browser opened, so the command now reports success there.
