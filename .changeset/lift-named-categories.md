---
"@bounda-dev/core": patch
---

A lift of restrictions and its announcement name the category of each restriction they lift (`lifts`), as their own `categories` do: the store records it in its catalogue of categories when the change commits, the migration that fills that catalogue reads it from the events and forget ledger the database holds, and the forget ledger's reconciliation leaves waiting, with `CategoryAheadError`, a lift whose restrictions name a category only newer code declares. Before, a lift whose `categories` was `null` committed again on a restored copy without recording the category it lifted, or waiting for code that declares it.
