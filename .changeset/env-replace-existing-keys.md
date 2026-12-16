---
"create-db": patch
---

`--env` now replaces an existing `DATABASE_URL` or `CLAIM_URL` in the file instead of adding a second one, and says when it did. Keys the file lacks are still appended, and other lines are left unchanged.
