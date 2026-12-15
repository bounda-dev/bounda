---
"@bounda-dev/core": patch
---

A memory store's transaction that fails no longer undoes a write made on the store itself while the transaction was touching a person's personal keys or forgetting a person's idempotency records. It used to read what its own write left only after the write's promise settled, so a write landing in between was taken for its own and put back with it; it now reads it at once, as its other writes do.
