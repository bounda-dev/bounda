---
"@bounda-dev/core": patch
---

**A backup from before you marked a field personal no longer brings back someone you forgot.** You mark `address` as personal data, someone asks to be forgotten, and later you move the field to another category and rename it to `street`. A backup from before you marked it, once restored, showed that address again: neither the copy nor the code knew it had ever been called `address`. It could also give out what a law only let you keep, or stop asking you about a move that waited. Now the copy ends as your database.

- **What the forget ledger keeps now:** the name of every field you mark as personal, such as `event:customer.CustomerRegistered:address`, beside the declaration it already kept. They are names of your code, and no data of anyone.
- **From when:** a ledger that exists already takes the names with the next change of your declaration. Until then, a copy like that one ends as before.
