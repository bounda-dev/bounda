---
"@bounda-dev/core": patch
---

An announced lift of a processing restriction that runs when its notice ends no longer logs `scheduled command no longer holds its claim; this run wrote nothing`. The lift used to cancel the scheduler entry it ran under, so the worker found its own claim gone; it now leaves the entry for the worker to complete under its claim, and the warning again means only that another worker took the entry over.
