---
"@bounda-dev/core": patch
---

**A restored backup holds what your database did of a field you renamed or split since.** You move `address` from `contact`, kept 30 days, to `invoices`, kept six years by law, and later rename it to `street`, or take a second field out of it. A backup from before all that, restored once those 30 days were over, destroyed the address your database still held. It could also bring back the half of a split field you had forgotten, destroy the other half, though nobody asked you to forget it or the law had you keep it, or move a value to a category kept for less without asking you. Now the copy follows each value through its names: it holds what the database held, and asks about the same changes.

- **Check by hand** what a restored copy holds of two fields that an upcast joined, or whose names it swapped, since the backup, and of an event whose fields changed while another change of it waited for you. Those are not followed yet. Check too a field split in two that you keep for different times, or one half of which you then renamed or moved: [Backups](https://docs.bounda.dev/guides/backups/#the-code-to-start-on) has the whole list.
- **Without any restore**, a field renamed more than once no longer asks you to accept a change from where an earlier name of it was.
