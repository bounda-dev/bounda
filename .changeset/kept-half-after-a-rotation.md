---
"@bounda-dev/core": patch
---

**What the law keeps of a split field stays through a rotation of the tenant key, and through days with the app stopped.** You split a field in two, someone asks to be forgotten, and the law keeps one of the halves. After `rotateTenantKey({ reseal: true })`, that half was destroyed once the days of the other ended. So was it when those days ended while no process ran and you accepted the change before the worker got to them. Now it is kept for its own category's days.
