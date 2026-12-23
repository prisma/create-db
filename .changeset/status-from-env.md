---
"create-db": minor
---

`create-db status` now works without a project ID. It reads `CLAIM_URL` from `.env` in the current folder, or from the file given with `--env`, and prints the state of that database, its claim link and its deletion time. The time is the service's when it sends one, else `DATABASE_EXPIRES_AT` from the file. `--json` also gives `remainingSeconds`. If the state can't be checked, the command still exits with code 0 and prints the link and the time from the file, with a `status_check_failed` warning. Without an env file it can read, or without a usable `CLAIM_URL` in it, it exits with code 1 and the new error `no_claim_url`. `DATABASE_URL` is never printed.

Each reminder that prints a claim link sends one `create_db:claim_reminder_shown` event with the project ID, and the link ends in `utm_content=reminder`. `status <projectId>` works as before.
