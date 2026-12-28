---
"@bounda-dev/cli": patch
---

**`bounda reproduce <id>` writes a test that fails as a dead letter did.** Point it at the store that holds the letter: it captures the history the handler read, with every personal value replaced, and writes a Vitest test beside it, ready to run and to commit. It says whether the failure repeats, and leaves doubles for the ports it used.

[Reproducing a failure in a test](https://docs.bounda.dev/guides/reproducing-a-failure/) has the details.
