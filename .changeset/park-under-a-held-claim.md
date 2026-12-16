---
"@bounda-dev/core": patch
---

A process handler no longer runs twice at the same time for one event when its instance fails while a delivery holding the event's inbox claim runs it. Another delivery of the event used to park it behind the failure without looking at that claim, and a dead-letter retry of the failure then ran the parked event's handler alongside the first. That delivery now holds the event while its claim is pending, and once the claim's lease has run out it takes the claim and parks the event under it.
