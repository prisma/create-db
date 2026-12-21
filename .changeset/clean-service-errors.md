---
"create-db": patch
---

Print a short message and hint on stderr, with exit code 1, when a command without `--json` fails because the service can't be reached or a request to it fails. Before, `create-db --region <id>` and `create-db regions` printed the internal error with its stack trace in these cases. Output with `--json` and the output of a successful run are unchanged.
