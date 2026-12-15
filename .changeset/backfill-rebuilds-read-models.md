---
"@bounda-dev/core": minor
---

When the personal data backfill seals for good what a person forgotten before a field was marked had in an event, the worker now rebuilds every read model that projects that event type, unless its view states it holds no personal data. Before, it only logged that these read models needed a rebuild, and they kept serving the forgotten values, such as a column kept in the clear, until someone ran one by hand. Until the rebuild is done, a query or export of such a read model is refused with `READ_MODEL_RESTORING`; `ReadModelRestoringError` takes the new reason `"sealed"` for it. A rebuild under way that started before the seal starts again from a fresh table. The warning now reads `personal data of persons forgotten before it was marked is sealed for good; the read models that project it are rebuilt`.
