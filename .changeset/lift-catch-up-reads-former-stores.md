---
"@bounda-dev/core": patch
---

Before it lifts or announces anything, `unrestrict`, and the worker's lift of an announcement come due, commits what the forget ledger holds of the person that the database lacks. It used to read only the ledger in force, so on a copy restored while a former store held a lift announced that a restriction asked since had called off, it committed that restriction calling nothing off, and the lift, committed later by the reconciliation, lifted the person's earlier restriction when due. It now reads every store the reconciliation reads, the former ones in `formerForgetLedgers` included: while one does not answer, `unrestrict` rejects with `ForgetLedgerUnavailableError` and the lift come due is retried, for every person, until the store answers or leaves the configuration. Of a change two stores hold, the one read committed counts.

It also used to commit a change of restrictions naming a category the app neither declares nor retires, which the reconciliation leaves for newer code and the next start of this code refuses once recorded. It now waits for that code, committing nothing first: `unrestrict` rejects with `CategoryAheadError`, and the lift come due waits without spending an attempt.
