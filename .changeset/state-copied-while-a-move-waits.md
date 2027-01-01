---
"@bounda-dev/core": patch
---

**A process is no longer handed what a forgetting kept only because the law requires it, if it copied the value while its field changed category.** Say `address` moves from `invoices`, which the law keeps, to `contact`, which keeps less, in an event and in the process state that copies it, and the change waits for `bounda personal-data changes --apply`. A process that handled the event in that time kept its copy in `contact`: once someone was forgotten in `invoices`, queries hid their address and the next step of the process still read it. Now the copy waits in `invoices` with the event's, and a step that names no basis reads `null`.

The copy also lives as long as the event's: it used to go when `contact` ended, and it now waits for your answer like the rest. Once you accept the change, both move to `contact`. If the process's own field is new, and so has nothing to move, its copy is in `contact` from the start, and a forgetting in `invoices` hides it from a step that names no basis.

**If a process copied such a value before you upgrade**, that copy stays in `contact` for as long as the process lasts.
