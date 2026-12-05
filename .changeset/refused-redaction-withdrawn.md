---
"@bounda-dev/core": minor
---

A redaction its transaction refuses, an event the store no longer holds or a field it can no longer reach between the check and the commit, is never applied later: its intention was in the forget ledger already, and a reconciliation applied what it reached after `redact` had told the refusal. The refusal now withdraws the intention in the ledger before it is told, with an entry that redacts no event, at the intention's time, under its id followed by `:refused`; the reconciliation, `applyAgain`, `bounda forget-ledger prune` and `bounda forget-ledger stranded` apply nothing of a withdrawn intention, and the prune removes the two together. When the ledger took the intention but does not take its withdrawal, `redact` throws `ForgetLedgerUnavailableError` with a message of its own, whose constructor takes `"refusal"`, since a reconciliation may still apply what the redaction reaches.
