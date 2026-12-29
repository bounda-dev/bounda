---
"@bounda-dev/core": minor
"@bounda-dev/react-router": patch
---

`@bounda-dev/core/host` holds what a package that ties Bounda to a web framework needs, whatever the framework: `createHostedApps`, the apps a process serves its requests from, one for all or one per tenant; `keyedClient`, whose commands carry a request's idempotency key; `refusalOf`, the HTTP status that answers each refusal; and `personalDataExportResponse` and `tenantExportResponse`. `@bounda-dev/react-router` now stands on it, and exports and does what it did.
