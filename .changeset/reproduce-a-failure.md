---
"@bounda-dev/core": minor
---

**A failure in production becomes a test that fails on your machine, with the personal data you marked replaced.** `app.captureReproduction(id)` takes a dead letter and captures the history its handler read, from every aggregate it touched. Give the result to `createTestApp({ registry, reproduction })`, retry the letter, and the handler fails as it did; once you fix the bug, the test passes.

- Every value marked `personal`, and every person's id, is replaced by another of the same form, the same one in every field. One with no other form to take, such as a boolean, or that can no longer be read, is `null`. The error's message is left out.
- A copy of one in a field you did not mark is replaced too, when the store can tell it is a copy. It cannot tell one of a forgotten person's value, one written another way, nor an id in some spellings in the middle of a text.
- **Those copies, and everything else you did not mark, stay as they are stored.** Read the file before you commit it to a public repository.
- It says whether it failed the same. When it does not, it says what it may depend on: the answer of a port, which Bounda does not store, or the exact value of a personal field. It says so too when the letter's message can no longer be read, and nothing can confirm it.
- No provider is called, since every port is a double, and nothing is written to your store. What a handler does outside without a port, it does again.
- Each capture is recorded in the access log as `captureReproduction`. **If your `onPersonalDataAccess` tells operations apart in an exhaustive `switch`, it stops compiling** until you add that case.

[Reproducing a failure in a test](https://docs.bounda.dev/guides/reproducing-a-failure/) has the details.
