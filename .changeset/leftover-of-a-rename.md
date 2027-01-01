---
"@bounda-dev/core": minor
---

**A personal value no longer stays under the old name of its field.** You store an address in a field not marked personal, rename the field with an upcaster that keeps the old one, `({ ...payload, street: payload.address })`, and mark `street`. Forgetting the person ended `street` and left the address readable under `address`, in the database, its backups and `app.events.read()`. Now an event, a process's state or a stored command that is written again in its current shape, as it is when its data is sealed, holds only what its schema declares, inside a `z.object` or a `z.array` too, as one written today does. An event an earlier version already wrote again keeps the old field until its next upcaster.

**If you still need a field an upcaster carries along**, declare it in the schema before you upgrade: what the schema does not declare is gone from the store once the event is written again.
