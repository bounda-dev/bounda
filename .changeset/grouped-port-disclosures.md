---
"@bounda-dev/core": minor
---

**A port that sends personal data records what it sends through the methods it groups in an object too.** `mailer.send(...)` was recorded as a disclosure, and `mailer.letters.send(...)` was not: the call went out for a restricted person as well, and its recipient was not told when the person was forgotten. Every method of the port is now held to the same, however deep in it.

- Such a method has to answer a promise, as those at the first level do: `.bounda/types.ts` names the one that does not, `letters.format`.
- A port that sends personal data holds methods and plain data alone. One with a promise, a class or a built-in object, as `client: Promise<Client>` or a `Map` of clients, no longer compiles, since no call to them is recorded: make them methods of the port.
- **A handler can no longer write to such a port, nor clone its data**: `mailer.channels.sort()` and `structuredClone(mailer.channels)` compile, and throw when they run. Copy what you need first: `[...mailer.channels].sort()` works, and an object inside it needs a copy of its own.
- A method that carries others, `Object.assign(send, { preview })`, keeps them, and a frozen port can be called.

What was sent through such a method before this version is on no record.
