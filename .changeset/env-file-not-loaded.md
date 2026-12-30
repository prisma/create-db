---
"create-db": minor
---

`create-db` and `create()` no longer load the `.env` file of the current folder into their process, so what it sets for your app doesn't change how they run. `DO_NOT_TRACK` in `.env` still turns the analytics events off. `CREATE_DB_WAIT_MS`, `NO_COLOR` and `CI` now count only when the environment sets them. If a script relied on `import "create-db"` to load `.env`, load the file yourself, for example with `node --env-file=.env`.
