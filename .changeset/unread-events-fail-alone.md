---
"@bounda-dev/core": patch
---

An upcaster that throws for one event, or a process's `state.upcast.ts` that throws for the state of one instance, no longer stops every subscriber. The read that met it rejected the whole dispatcher pass, at every poll, with no failure recorded anywhere, and `app.getLag()` rejected with it. Now only what takes the event fails on it, the way it fails on anything else: a projection or any other subscriber stops before it and tries it again on its back-off, its lag and its last failure naming it; a policy or a process retries it and dead-letters it, and carries on with its other events. An instance whose state cannot be read fails its next step so and parks what comes for it after, while the other instances carry on. A subscriber that does not take the event reads past it, and retrying a letter once code whose upcaster reads the event runs goes through. What an upcaster throws that says newer code wrote the event still waits for that code.
