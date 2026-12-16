---
"@bounda-dev/core": patch
"@bounda-dev/postgresql": patch
---

A read model rebuild that starts from a fresh shadow now forgets, in the same step, the progress of every rebuild of that read model, not only its own. While two versions of the code rebuilt the same read model, as in a rolling deploy, a rebuild one version had paused could resume on the fresh shadow the other had just opened, as if that shadow still held the events it had projected, and put in place a table without them until the next rebuild. Such a rebuild now starts again from a fresh shadow. `rebuildFencing` names the prefix of the progress checkpoints, `progress`, which an adapter's `rebuildReadModel` clears when it opens a fresh shadow.
