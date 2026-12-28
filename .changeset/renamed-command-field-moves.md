---
"@bounda-dev/core": patch
---

**Forgetting a category now cancels a scheduled command whose field you moved there in a release that also changed the command's shape.** A reminder scheduled a month ahead holds an address in `contact`. The next deploy renames `addr` to `address` with an upcast and marks it in `notes`. `app.forget(id, { categories: ["notes"] })` left the reminder as it was: `exportPersonalData` still gave the address, and the reminder ran with it on its day. Now the address moves to `notes` with the rest, so that forgetting cancels the reminder, and forgetting `contact` no longer does. The dead letter of a command that failed follows the same rule. Any upcast was enough, also one that only added a field beside the one that moved.

**A command scheduled before such a deploy, if you made it with an earlier version, stays in the category it was in**: its values are not gone through again. Forgetting the whole person cancels it, as before.
