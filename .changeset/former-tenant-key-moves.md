---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
---

Move a tenant's only key record out of a former tenant key store instead of leaving it there. While the store in force holds no record of the tenant, an app's start reads the stores `formerTenantKeys` names and moves the whole record into the store in force before anything reads it, a forgetting before any other copy, else a copy holding every key the others hold; it refuses to start, rather than make a key anew, while a former store cannot be read or the copies hold different keys, and a tool that opens the database's encrypted files without the app refuses the same way. `removeStaleTenantKeys`, `bounda tenant-key remove-stale` and `removeKeyCopies` move such a record on the same terms before they remove the copy, each copy's record in the access log saying `moved`, and `RemovedStaleTenantKeys.removed` entries and `RefusedStaleTenantKey` carry `moved`. `createWorker`'s `scheduled` now calls `removeKeyCopies` on the objects of those tenants too, logging how many it reached as `only`. `bounda tenant-key status` exits with `2` while a tenant's only record is in a store its configuration does not name, and takes `--json`.
