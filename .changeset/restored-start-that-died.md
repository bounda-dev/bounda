---
"@bounda-dev/core": patch
---

**A start on a restored backup no longer shows whom you had forgotten when the start before it was cut short.** The start forgets them again and then takes them out of the read models. If the process died between the two, the next start found nothing left to forget, and its queries answered with what a read model keeps in the clear of them (`.personal({ clear: true })`), copies in other people's rows included. In the `web` role it went on until a worker ran. Two instances starting at once on the same copy could meet it too, without a crash. Now each start waits until the read models show what any of them forgot, restricted or corrected again. When a projection fails meanwhile, the start goes on as before, and now the `web` role tries it again by itself every few seconds.

A start with nothing to apply again reads one row more, and does nothing else. Columns that are not kept in the clear were never affected: their key was gone.
