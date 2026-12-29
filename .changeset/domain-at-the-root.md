---
"@bounda-dev/cli": minor
---

**`domain/` and `read/` can live at the project root.** `bounda generate --app-dir .` reads them there, for a web framework that takes `app/` for its routes. The generator now lists, watches and cleans those two directories and nothing beside them, so it never enters `node_modules`. `--watch` follows either as it is created, deleted or moved into place. It no longer regenerates on a change elsewhere in the application directory: after changing a module outside them that shapes an aggregate's state, run `bounda generate`.

`@bounda-dev/cli` also exports `watch`, which does what `--watch` does for a host whose development server regenerates by itself.
