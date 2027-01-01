---
"@bounda-dev/core": patch
"@bounda-dev/postgresql": patch
---

**A new read model is ready sooner.** A rebuild, `bounda rebuild` or the one your app starts by itself, no longer sends your database a statement for each row your projections write: it writes what a batch of events changed together, and reads a row your projections keep updating once a batch. With a read model of one row an order, on PostgreSQL, it takes less than half as long. Your projections do not change, `client.raw` included.
