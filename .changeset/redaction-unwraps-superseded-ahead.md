---
"@bounda-dev/core": patch
---

A redaction unwraps, before it opens its transaction, the keys a reseal superseded and has not destroyed yet with the rest of the person's keys, where it left them to be unwrapped inside it: while a reseal runs, a value the redaction reaches may still be sealed under one. A store that runs its transactions one at a time, behind the append lock on PostgreSQL, no longer waits on a remote key service for it. A superseded key that does not unwrap now stops the redaction before its transaction opens, as any other key of the person already did.
