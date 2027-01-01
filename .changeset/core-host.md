---
"@bounda-dev/core": minor
"@bounda-dev/react-router": patch
"@bounda-dev/cloudflare": patch
---

`@bounda-dev/core/host` holds what a package that ties Bounda to a web framework needs, whatever the framework:

- `createHostedApps`, the apps a process serves its requests from, one for all or one per tenant. With `takeover: false`, a call serves the apps an earlier one under the same key runs instead of stopping them: for a framework that evaluates a module more than once per process.
- `tenantOfRequest` and `actorOfRequest`, which tenant a request reaches and who makes it, and `actAs`, the client it is served with, acting as who the host names. A request whose tenant or actor cannot be named is recorded in the host log and refused.
- `keyedClient`, whose commands carry a request's idempotency key, and `refusalOf`, the HTTP status that answers each refusal.
- `personalDataExportResponse` and `tenantExportResponse`.
- `nextWake`, when to run an app again on a host with no background loop, from what `runUntilIdle`, `nextDueAt` and the app's lag report, and `wakeLagOf`, which reads that lag.

`@bounda-dev/react-router` and `@bounda-dev/cloudflare` now stand on it, and export and do what they did, but for one error: when `tenant` gives something that is no name, such as a whole session, it says its type and no longer quotes it.
