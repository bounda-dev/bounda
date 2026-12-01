---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
---

Remove the forget ledger in Workers KV. KV shows a key it has taken after no stated bound ("up to 60 seconds or more"), so a reconciliation reading it could never tell that it had read every forgetting a restore lost: an entry listed later than it reads was never applied again. On Cloudflare the forget ledger is `durableObjectForgetLedger({ storage })`, whose keeper shows every write at once; name it as `forgetLedger.store`, and a keeper you moved from among `formerForgetLedgers`. Gone from `@bounda-dev/cloudflare`: `kvForgetLedger`, `createKvForgetLedger`, `KV_LIST_DELAY_MS`, `KV_FORGET_LEDGER_ROOT`, `expireKvForgetLedger`, `planKvForgetLedgerExpiry`, `kvExpiryByTenant`, `sweepForgottenKvForgetLedger` and their types, the `./forget-ledger` subpath, and the sweep of KV forget ledgers in `createWorker`'s `scheduled`. Gone from `@bounda-dev/cli`: `bounda forget-ledger expire`, and with it its optional peer dependency on `@bounda-dev/cloudflare`. Gone from `@bounda-dev/core`: `forgetLedgerExpiryLogOf` and `forgetLedgerClearLogOf`, which only those served, and `removed` from the detail of `expireForgetLedger`, now recorded only for a ledger of your own that erases its entries on its own. `kvTenantKeys` stays.
