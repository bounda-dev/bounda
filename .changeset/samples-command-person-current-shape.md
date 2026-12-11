---
"@bounda-dev/core": patch
---

`captureStoredSamples` stands in for the person a scheduled command stored in an older shape names in its current one. It read the command's `person` field in the shape it was stored in, so when an upcaster renamed that field (`who` to `contact`), or filled it from the aggregate id the older version named its person by, the person's real id went into the samples file in the clear. The sample still keeps the payload as stored; a command whose upcasters throw on it is read as stored, as before.
