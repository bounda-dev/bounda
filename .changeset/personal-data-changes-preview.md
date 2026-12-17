---
"@bounda-dev/core": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": minor
"@bounda-dev/cli": minor
---

**See whose data a change of `bounda.personal-data.ts` would destroy before you accept it.** `bounda personal-data changes` prints, under each change that waits, how many persons' data accepting it destroys now, how many of them each recipient is told of, and how many more are restricted, whose data goes once the restriction is lifted. It writes nothing. `app.previewPersonalDataChanges()` answers the same on every client, a Worker's included.
