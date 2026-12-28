---
"@bounda-dev/cloudflare": patch
"@bounda-dev/cli": patch
---

**A failure inside a Durable Object becomes a test too.** `captureReproduction(stub, letterId)` has the object capture a dead letter, with every personal value replaced. Save what it answers, and `bounda reproduce --from <file>` writes the test that fails the same, with the Worker's `env` in it.

[Reproducing a failure in a test](https://docs.bounda.dev/guides/reproducing-a-failure/#on-cloudflare) has the route to copy.
