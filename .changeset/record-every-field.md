---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

The record of processing lists every field. `personalDataInventory` and `bounda personal-data inventory` now write version 2 of the format (`PERSONAL_DATA_INVENTORY_VERSION`): `unmarked` lists each field that carries no mark, one that cannot hold text, a moment of a process state, or one a finding names, so with the person, the personal fields and `notPersonal` every field of every event, command, process state and read model appears once; each personal field in the default category is a `no-basis` finding of its own, naming its holder and field, where version 1 gave one count; and each record says in `withheld` what a person's export holds back of its entries under article 15(4), as the export's own `withheld` names it, which the text and Markdown now write from it. A record of a change to personal data that `app/audit.ts` fails to take is counted in the new `bounda.access_log.unrecorded` metric, by operation, beside the line it is logged at `error` with.
