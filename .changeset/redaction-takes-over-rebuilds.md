---
"@bounda-dev/core": patch
---

A redaction no longer waits for good on a rebuild under way that nothing runs any more. Its old values wait until every rebuild under way of a read model with personal fields has projected the redaction, and one left paused with `maxEvents`, or by a process that died, as one that crashed right after it started, never did: the worker never settled the redaction, so the old value stayed in scheduled commands, dead letters, subscribers' failures and events written since, until someone ran that rebuild again by hand. The worker now takes such a rebuild over, as it does for a read model that projects a type the redaction reached, and runs a slice of it a pass, from where it stood, until it has projected the redaction. A rebuild run by hand meanwhile stops with `RebuildSupersededError`; running it again goes on from where the worker got.
