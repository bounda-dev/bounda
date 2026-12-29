---
"@bounda-dev/core": patch
---

**Forgetting someone now reaches a field you marked as personal while another change waits for you.** Say one deploy moves `email` to a category that keeps less, which waits until you run `bounda personal-data changes --apply`, marks `address` as personal, and adds an upcast. The events stored before stayed as they were until you accepted, with the address in the clear: if someone asked to be forgotten meanwhile, their address could still be read, and `exportPersonalData` gave it. Now the worker seals it where it is, in the category you marked it in, and forgetting them destroys it, whether or not you have accepted the other change. The copies read models made of it in other people's rows go too, without a `bounda rebuild`. A restored copy does the same.

When an upcast joins the two into one field, the address stays with the email, in the category that one waits in, until you accept the move.

- **If an earlier version already left such an event**, it stays as it is until you accept the change that waits, which seals it.
- **Some values stay in the clear until you accept**, and the app logs a warning that names the event and the fields: one the upcast throws on once it reads `null`, as the event could no longer be read after a forgetting, and one that also gives a field you did not mark as personal, which would be lost with it.
