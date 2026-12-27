---
"@bounda-dev/core": patch
---

**A restored backup no longer brings back what a retention had already destroyed.** Someone asks to be forgotten, the law keeps their address for 6 years, and the 6 years pass: the database destroys it. If a later deploy then marked `address` in a category kept for longer, such as the default one, and you restored a backup from before, the copy kept the address, gave it in `exportPersonalData` and asked you to accept its move. Now it destroys it as it starts, and asks nothing about it.

The copy also destroys it when the person was restricted after the 6 years had passed: it no longer comes back until the restriction is lifted.

Bounda 0.8.0 is the one version that does this. If you restored a backup with it, restore it again with this version, or run `bounda personal-data changes`: a move from a category whose retention has passed may be holding such data, and accepting it destroys it.
