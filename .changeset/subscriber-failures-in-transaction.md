---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
---

The dispatcher files a subscriber's last failure in the transaction that reads whom its event names, so a walk that seals a retired type's marks meanwhile can no longer leave the failure's text sealed for someone else: it seals the text outside, reads the marks again inside, and tries again when they moved. **Breaking for an adapter of your own:** `StorageTransaction` gains `subscriberFailures`, a `SubscriberFailureStore` whose writes commit with the transaction's other writes or not at all, and the storage transaction contract checks it; the adapters of SQLite, libSQL, PostgreSQL, the Durable Object and memory give it.
