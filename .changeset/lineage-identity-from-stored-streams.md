---
"@bounda-dev/core": minor
---

An aggregate or a process whose names the store has not recorded yet, as on a store an earlier Bounda wrote, takes as its identity the name the store holds its streams under, and only while it holds none the first name of its `formerly`. Before, it always took the first name of `formerly`, which the start then recorded for good: an `order` listing `formerly: ["sale"]`, or a `purchase` listing `["sale", "order"]`, on a store that held `order:*` streams read none of their history, wrote a new stream for an id that had one, and its processes left unhandled, without an error, the events of the instances they had opened.

The app, `rebuildReadModel` and the forget ledger's prune and stranded listing refuse, with `ConfigurationError`, a store that holds streams under two names of such an aggregate or process, as a folder once renamed without `formerly` leaves it: `purchase: the store holds streams under "order" and "sale", and has recorded no name of this aggregate: they are the streams of different aggregates, not of one renamed`. Take out of `formerly` the name whose streams it does not read, and retire the aggregate or process of that name.
