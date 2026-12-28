---
"@bounda-dev/cli": patch
"@bounda-dev/core": patch
---

**`bounda reproduce <id>` writes a test that fails as a dead letter did.** Point it at the store that holds the letter: it captures the history the handler read, with every value marked `personal` replaced, and writes a Vitest test beside it, ready to run. What you did not mark stays in that history as it is stored, except the copies of those values it can tell, so read it before you commit it. It says whether the failure repeats, and when it depends on what a port answered, it leaves a place in the test to write it.

A test app given a `reproduction` has a double of every port you leave out of `ports`, the one the failure was captured with. So the test repeats what the command saw, and reaches no provider.

[Reproducing a failure in a test](https://docs.bounda.dev/guides/reproducing-a-failure/) has the details.
