# Product principles

What Bounda chooses, and why. Read this before you add or change something its users see: an export, a file convention, a default, an error, a command, a docs page. If a task asks for something that goes against a principle, say so before you build it.

The principles say what stays true as Bounda grows. What it has today is in the docs. None is beyond question. If one leads to a worse design, make the argument and change it here; do not work around it.

Bounda gives a TypeScript app the whole history of its data without the ceremony of event sourcing. Every principle serves that sentence.

1. **The file is the declaration.** A module's place and name say what it is, with no registry, bus or repository to keep in sync by hand. Types are inferred; intent is written, never guessed: which event begins an aggregate, what a port asks for, what a command may reject. A new convention brings its whole contract at once: its type in `+types`, what the compiler checks, and who checks what the compiler cannot. ([Conventions](https://docs.bounda.dev/reference/conventions/))
2. **Fail early, say the way out, and lose nothing in silence.** What can fail to compile does. What the compiler cannot see is refused at the start, not in production a week later. What the runtime gives up on after that is kept until an operator decides. An error names the module, says why, and says what to write instead. A new refusal ships with its way out. ([What a start refuses](https://docs.bounda.dev/guides/what-a-start-refuses/), [dead letters](https://docs.bounda.dev/guides/dead-letters/))
3. **Simple to start, room to grow.** One database is enough to run an app; personal data adds two small stores, for keys and for forgettings, because they protect nothing if a copy of the database carries them. Any other infrastructure, a broker for one, is a choice the framework gives an app, never something it asks of it. Taking it changes the configuration, not the modules, and weakens no promise: the event store stays the source, and nothing comes between a write and the app's own read models. ([How Bounda runs](https://docs.bounda.dev/concepts/how-it-runs/), [where a broker goes](https://docs.bounda.dev/concepts/where-a-broker-goes/))
4. **Promise only what holds, and say where it stops.** A guarantee says how strong it is and what it does not cover. Nothing is claimed without the mechanism and the test that back it, and what is missing goes on the list of limitations the day it is known. ([Delivery guarantees](https://docs.bounda.dev/concepts/delivery-guarantees/), [limitations](https://docs.bounda.dev/reference/limitations/))
5. **What happened is never edited.** The runtime rewrites a stored event only to seal or erase personal values. Old shapes and old names are read through what the code declares about them (`upcasts`, `formerly`, `retired`). The way out of a bad deploy is forward, never back. ([Changing events](https://docs.bounda.dev/guides/changing-events/))
6. **A read model can always be thrown away.** A projection writes only to its own read model and calls no one, so a rebuild gives the same answer, less what was forgotten since. A feature that breaks this belongs in a policy. ([Projections call no one](https://docs.bounda.dev/concepts/projections-call-no-one/))
7. **The protective choice is the default, and destroying takes a decision.** A text field that does not say whether it is personal does not compile. A change that would destroy data waits until someone accepts it. ([Personal data](https://docs.bounda.dev/personal-data/), [changing the declaration](https://docs.bounda.dev/personal-data/changing-the-declaration/))
8. **The same guarantees on every adapter.** One set of contract tests proves them, and an adapter that does not pass it is not finished. An engine may bring its own limits, which its page lists, but never its own meaning of a guarantee. ([Your own adapter](https://docs.bounda.dev/adapters/your-own/))
9. **The domain depends on nothing outside.** Each aggregate and read model writes the ports it needs, and only its `infrastructure/` knows a provider. `core` knows no web framework: that lives in a package of its own, and docs and samples explain Bounda with `app.commands` and `app.queries`, naming a framework only where the fact is about it. ([Every module is a hexagon](https://docs.bounda.dev/concepts/every-module-is-a-hexagon/))
10. **The best design, not the shortest path.** Choose what is conceptually right for the framework, as if nothing were built yet, and make the bigger change when that is what it takes. A workaround is not a design. Neither what one host bills nor compatibility justifies a worse one: until 1.0 a breaking change is a `minor` changeset that says what to change, and the old API goes.

## When two collide

What cannot be undone comes first:

1. The history, and the people in it.
2. Promising no more than what holds.
3. Simplicity for whoever writes the app.
4. Speed and cost.

So an app that declares personal data does not start while its forget ledger is out of reach: protecting people wins over being available.

The threat model is in [SECURITY.md](SECURITY.md).
