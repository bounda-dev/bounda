---
"@bounda-dev/core": minor
---

A process now parses its stored state with its `state` schema whenever it loads an instance, as it already parsed what a handler returns. A handler gets the state its type promises: a field added to the schema since the state was stored arrives with its default instead of absent, a field taken out of it is gone, and a process with no `state` gets `{}`. A stored state the schema refuses, such as a field whose type changed, fails every step that would hand it to a handler or write it again with `VALIDATION_FAILED` (`Process <name> loaded a state for <id> its schema refuses`), and its dead letter holds the instance as any failure does; routing, parking, completion and giving up on the letter still work. Personal fields are opened before the parse, and read as `null` once their person is forgotten. Since the state goes through `state` at every load and every step, a `.transform()` in it must take what it returns and return it unchanged.
