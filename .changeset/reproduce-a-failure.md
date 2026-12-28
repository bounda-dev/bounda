---
"@bounda-dev/core": patch
---

**A failure in production becomes a test that fails on your machine, with no personal data in it.** `app.captureReproduction(id)` takes a dead letter and captures the history its handler read, from every aggregate it touched. Give the result to `createTestApp({ registry, reproduction })`, retry the letter, and the handler fails as it did; once you fix the bug, the test passes.

- Every value marked `personal`, and every person's id, is replaced by another of the same form, the same wherever it appears. The error's message is left out.
- It says whether it failed the same. When it does not, it says what it may depend on: the answer of a port, which Bounda does not store, or the exact value of a personal field. It says so too when the letter's message can no longer be read, and nothing can confirm it.
- No provider is called, since every port is a double, and nothing is written to your store. What a handler does outside without a port, it does again.
- Each capture is recorded in the access log as `captureReproduction`. If your `onPersonalDataAccess` tells operations apart in an exhaustive `switch`, it has one more.

[Reproducing a failure in a test](https://docs.bounda.dev/guides/reproducing-a-failure/) has the details.
