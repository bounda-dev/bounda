---
"@bounda-dev/core": patch
---

**An app on a local SQLite database no longer stops for good inside one of its own transactions.** A local database, a file or in memory, has one connection: a statement made outside a transaction waits for the transaction to end. In four places the runtime read the database that way from inside a transaction, so the read waited for the transaction and the transaction for the read, and from then on nothing answered, commands and queries included. PostgreSQL with its pool, a libSQL server and a Durable Object did not stop.

- **After a restore, the app did not start** once the forget ledger held a forgetting the retention had made and the restored copy lacked, and the person was still past the retention: applying it again read how far the retention's records reach outside the transaction that forgets. Nothing else was needed for it.
- **A read model with a personal field marked `.index()` or `.unique()` stopped projecting** at the first event after five minutes in which nothing had read the database's key, as a search by that field or a command with an idempotency key does, or after the clock went back. `runUntilIdle` never returned.
- **A command sent with an idempotency key, whose answer names no one,** stopped if those five minutes ended, or the clock went back, while it ran.
- **A reseal**, as `rotateTenantKey({ reseal: true })` starts, stopped as it sealed the remembered answers again, unless something had read the database's key in the five minutes before.

A transaction now takes the database's key before it opens and reads the retention's records through its own stores. An instance still learns of the key a reseal puts in force within five minutes; what a transaction works with is older only by the time it waited and ran, well inside the ten minutes a reseal waits before sealing again.

`@bounda-dev/core/adapter/testing` gains `withinTransactionContract`, which runs the four on an adapter and fails, naming the call, when the app reads its database outside a transaction it is in.
