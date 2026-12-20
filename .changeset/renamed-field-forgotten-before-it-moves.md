---
"@bounda-dev/core": minor
---

**Forgetting the category a field left no longer destroys a value whose field an upcast renames.** Rename a field and move it to another category in one deploy, `addr` in `contact` to `address` in `invoices`, and forget `contact` before the worker gets to the event: the value was still stored under `addr`, so the forgetting did not find it to move it first, and destroyed the address the law keeps for 6 years in `invoices`. A copy restored from before the deploy lost it too, once the 30 days of `contact` were over or the person had been forgotten.

A forgetting, the retention's and one applied again after a restore included, now reads an event stored in an older shape through its upcasts, so it finds each value by the field it gives. One that gives several fields, as an address split in two, goes to the category that keeps it most of those the forgetting does not reach. The worker then seals each field in its own, which ends those it does reach: until then they can still be read. A field among them whose move waits for you goes on waiting, as `personalDataChanges` tells. One applied again goes by the name the value had when it was asked for. A field that takes the name another value had in an older shape, as two whose names are swapped, is the exception: its values are found by the name they are stored under, as before.
