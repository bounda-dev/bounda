---
"@bounda-dev/core": patch
---

**A backup restored while the app runs no longer brings anyone back through a command or pending work.** Queries already refused to answer from the copy. Commands did not: until the app noticed the restore, up to five seconds later, and for as long as the forget ledger could not be read, a command answered with the data of someone forgotten since, or handed it to a port. Their policies, processes and scheduled commands ran too, so they could be sent an email.

- **A command that finds the restore** forgets again whoever the forget ledger says, reads again and goes on. The caller notices nothing.
- **While the forget ledger cannot be read after a restore**, a command that concerns a person is refused with `RESTORE_UNRECONCILED`, which `@bounda-dev/cloudflare` answers as a 503, and policies, processes and scheduled commands wait without spending an attempt. Everyone else's work runs once the ledger is back.
- **Several commands at once no longer look like a restore.** An event committed while the app checked could be taken for one: the background jobs started over and `bounda status` counted a restore nobody made.

The check costs each command that concerns a person a few reads. A command that touches no personal data does none.

[After a restore](https://docs.bounda.dev/guides/after-a-restore/#commands-and-pending-work) says what each part of the app does.
