---
"@bounda-dev/core": patch
---

Two things the docs inside `@bounda-dev/core` said and the code does not do are put right: a process's `timeout` needs no `at-timeout.ts`, since only a `deadline()` and its `at-` file come in pairs, and the delayed welcome email compiles with a personal `email` and is not sent once the user is forgotten.
