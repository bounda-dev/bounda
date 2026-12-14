---
"@bounda-dev/core": patch
---

A strict redaction of personal data drops the rows by which an earlier reconciliation of the same redaction waited on events this code could not yet reach, which it left before for the next reconciliation to tidy. A redaction also writes its own checkpoint rows where it read before whether they were needed; what it seals and reports is unchanged.
