---
"@bounda-dev/cli": minor
---

**`domain/` and `read/` can live at the project root.** `bounda generate --app-dir .` reads them there, for a web framework that takes `app/` for its routes. The generator now lists, watches and cleans those two directories, not everything beside them, so it never enters `node_modules`. `--watch` follows either as it is created, deleted or moved into place, and regenerates on a change elsewhere only to a module that shapes an aggregate's state through relative imports.

`@bounda-dev/cli` also exports `watch`, which does what `--watch` does for a host whose development server regenerates by itself.
