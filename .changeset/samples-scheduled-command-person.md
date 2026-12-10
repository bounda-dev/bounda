---
"@bounda-dev/core": patch
---

Stored samples no longer keep in the clear the id of the person a scheduled command names when its payload seals nothing, such as a delayed `placeOrder({ customer, total })` with no personal field set: capture takes that person from the command's marks, by its `person` field or its aggregate id, as it does an event's, and replaces the id with a stand-in.
