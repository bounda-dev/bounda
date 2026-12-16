---
"@bounda-dev/core": patch
---

A process event routed to a failed instance no longer runs its handler without the event's inbox claim when a retry resumes the instance before the event's step commits. The step now stops before the handler and the delivery takes the claim, so another instance holding it makes the event wait instead of handling it twice.
