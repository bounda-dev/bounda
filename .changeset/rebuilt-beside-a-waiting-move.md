---
"@bounda-dev/core": minor
---

**Rebuilding a read model no longer shows what a forgetting kept only because the law requires it, while the field changes category.** Say `address` moves from `invoices`, which the law keeps, to `contact`, in the event and in the read model. Until the worker has moved the stored addresses, or while the change waits for `bounda personal-data changes --apply`, they stay in `invoices`. If someone had been forgotten there, a `bounda rebuild` in that time sealed their address in the read model as if they had just given it, and every query answered it. Now the rebuilt row stays restricted, as it was before the rebuild: only a query that says why it reads restricted data gets the address.

The same goes for a field an upcast makes of two, one of them in `invoices`: a row that copied it into a `contact` column showed both once the one in `invoices` was forgotten, rebuilt or not.

**If you rebuilt a read model while such a move was under way**, or one that copies such a joined field, run `bounda rebuild` for it once you upgrade. A row rebuilt before the values have moved goes with the category they leave too, so rebuild it again once they have.
