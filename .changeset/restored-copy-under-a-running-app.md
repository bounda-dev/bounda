---
"@bounda-dev/core": patch
"@bounda-dev/react-router": patch
---

**A backup restored while the app runs no longer brings anyone back through a command or pending work.** Queries already refused to answer from the copy. Commands did not: until the app noticed the restore, up to five seconds later, and for as long as the forget ledger could not be read, a command answered with the data of someone forgotten since, or handed it to a port. Their policies, processes and scheduled commands ran too, so they could be sent an email.

- **A command that finds the restore** forgets again whoever the forget ledger says, reads again and goes on. The caller notices nothing.
- **While the forget ledger cannot be read after a restore**, a command that concerns a person is refused with `RESTORE_UNRECONCILED`, which `createWorker` and `failure()` answer with a 503, and policies, processes and scheduled commands wait without spending an attempt. Everyone else's work runs once the ledger is back.
- **A copy restored just as the app reads the forget ledger** has the ledger read from the start. The read under way could move the copy past the entry of someone it had brought back, who then stayed readable for good.
- **An app no longer believes it was restored when it was not.** An event committed while the app checked could be taken for a restore: the background jobs started over, and pages answered with a 500 until they had. A form with an `IdempotencyKeyField`, or an app with a process, met it in a few of every hundred submissions.

The check costs each command that concerns a person a few reads. A command that touches no personal data does none.

[After a restore](https://docs.bounda.dev/guides/after-a-restore/#commands-and-pending-work) says what each part of the app does.
