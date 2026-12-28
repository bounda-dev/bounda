---
"@bounda-dev/core": patch
---

Three things the docs inside `@bounda-dev/core` said and the code does not do are put right: a retried policy or process never finds what its failed run's commands decided, an idempotency key is refused for another actor too, and a policy's or a process's `forget` waits while the person is restricted.
