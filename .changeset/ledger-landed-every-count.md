---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
---

Read the forget ledger in the order it took its writes, so an entry that lands long after its time, as one whose call was given up for the ledger's timeout, is read however old it is. `ForgetLedger` gains an optional `readLanded`, which every Bounda ledger gives: SQL and Durable Object ledgers number each write as it commits, and Workers KV stamps each with when its object wrote it, read a minute back. A ledger of your own without it is still read by time. Every ledger now keeps every value of a mark with each time it was raised, so two restores counted with one number while the ledger could not be read are both counted, on SQL and Durable Object ledgers too. The SQL forget ledger takes a fourteenth version: a `landed` column, a `forget_ledger_landing` table, and marks keyed by value and time.
