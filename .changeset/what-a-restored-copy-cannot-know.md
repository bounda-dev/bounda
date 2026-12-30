---
"@bounda-dev/core": patch
---

**The docs say what a restored copy cannot know, and on which code to start it.** [After a restore](https://docs.bounda.dev/guides/after-a-restore/#what-the-copy-cannot-know) lists where a copy differs from the database it replaces. [Backups](https://docs.bounda.dev/guides/backups/#the-code-to-start-on) gives the order that avoids one of those: start the copy on the code its database was running, and deploy newer code once `bounda status` says the backfill is `caught up`, a few minutes after the start.
