---
"@bounda-dev/core": patch
"@bounda-dev/postgresql": patch
---

A read model rebuild that starts from a fresh shadow now forgets, in the same step, the progress of every other rebuild of that read model, and keeps its own at 0. While two versions of the code rebuilt the same read model, as in a rolling deploy, a rebuild one version had paused could resume on the fresh shadow the other had just opened, as if that shadow still held the events it had projected, and put in place a table without them until the next rebuild. Such a rebuild now starts again from a fresh shadow. `rebuildFencing` names the prefix of the progress checkpoints, `progress`, under which an adapter's `rebuildReadModel` leaves only the new rebuild's progress when it opens a fresh shadow.
