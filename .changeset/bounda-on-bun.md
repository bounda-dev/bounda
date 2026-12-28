---
"@bounda-dev/cli": patch
---

**The `bounda` command runs on Bun without Node installed.** `bounda` did not start there, so neither did `bun install` in a new project, which runs `bounda generate`. It now does, and infers the state of your aggregates as it does on Node.
