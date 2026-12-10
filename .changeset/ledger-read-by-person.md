---
"@bounda-dev/core": minor
---

`ForgetLedger.read` takes an optional `personId`, and then reads only that person's entries, in the ledger's order past `after` as before. A lift reads the forget ledger by the person for the restrictions asked of them, where it read the ledger whole. The memory, SQLite and Cloudflare ledgers apply it, and `forgetLedgerContract` checks it; a ledger of your own that ignores it still works, read whole as before. The forget ledger's migration 17, on SQLite and the Durable Object, indexes its entries by tenant and person, and `forgetLedgerPersonIndexStatement`, from `@bounda-dev/core/adapter/sql`, gives a SQL adapter's migration that index. Stop every instance of the previous version before migrating, as for any release that migrates.
