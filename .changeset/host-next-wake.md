---
"@bounda-dev/core": minor
"@bounda-dev/cloudflare": patch
---

`@bounda-dev/core/host` says when to run an app again on a host with no background loop: `nextWake`, from what `runUntilIdle`, `nextDueAt` and the app's lag report, and `wakeLagOf`, which reads that lag. `@bounda-dev/cloudflare` now takes them from there, and does what it did.
