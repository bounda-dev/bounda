---
"@bounda-dev/core": patch
---

**Forgetting someone no longer destroys what another field of the same value keeps.** An upcast makes two fields of one value, as `address` repeated in `billing`. Until the worker has written the event again, or while the move of `address` waits for you to accept it, the event holds the value once, for both. The value was lost for `billing` too, though it is in a category the law keeps, when:

- the person objected, and `address` was in a category of a public task, which an objection ends;
- you forgot them once the days of the category `address` waits in were over, before the retention had run, as when no process had been running;
- you moved `address` to the category of `billing` once its own days were over, while an instance of the earlier code was still running;
- you forgot the category of `address` alone, moved both fields to the same category, and forgot the one `billing` came from before the worker had got to the event.

Now the value goes to the category that still keeps it. What was lost before you upgrade does not come back.
