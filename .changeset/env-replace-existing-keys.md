---
"create-db": patch
---

`--env` now replaces an existing `DATABASE_URL` or `CLAIM_URL` in the file instead of adding a second one, removes duplicates left by earlier versions, and says when it replaced a value. Keys the file lacks are still appended, and other lines are left unchanged.
