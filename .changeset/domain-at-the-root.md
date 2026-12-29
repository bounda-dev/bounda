---
"@bounda-dev/cli": minor
---

**`domain/` and `read/` can live at the project root.** `bounda generate --app-dir .` reads them there, for a web framework that takes `app/` for its routes. The generator cleans only those two directories, wherever they are, and at the root `--watch` watches only them, so neither enters `node_modules`.

`@bounda-dev/cli` also exports `watch`, which does what `--watch` does for a host whose development server regenerates by itself: it does not keep that process running, and `onStart` says when each run begins. Runs of `generate` and `watch` on the same project take turns within a process.
