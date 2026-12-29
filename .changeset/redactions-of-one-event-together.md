---
"@bounda-dev/core": patch
---

**A restored backup no longer shows a value you had redacted when you had redacted another one of the same event, and renamed its fields since.** You redact someone's `name`, later their `alias`, both on the same event, and a deploy then renames the two fields. If you restored a backup from before the redactions, the start sealed `name` again and wrote the event with its new fields, so the second redaction named a field the event no longer had. The value of `alias` could be read again, and `status().forgetLedger` counted that redaction in `blocked` for good.

Now the event keeps the shape it is stored in while another redaction that names it is left to apply, so each one seals what it named, under its own id and time. `applyAgain` does the same with the ones you give it in one call.

If a copy you restored before this version still counts one in `blocked`, `redact` the value by the name its export gives it now.
