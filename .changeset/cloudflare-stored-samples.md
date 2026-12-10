---
"@bounda-dev/cloudflare": patch
"@bounda-dev/cli": patch
---

A Durable Object captures samples of its own store: `captureStoredSamples(stub, { perVersion })` from `@bounda-dev/cloudflare` resolves to the text of the file `bounda samples capture` writes, redacted the same way, for `checkStoredSamples`. Call it from a route of your own Worker behind your own authentication; `createWorker` serves no operator route. `bounda samples capture` on a Cloudflare project now says so instead of failing to load it.
