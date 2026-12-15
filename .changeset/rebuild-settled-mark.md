---
"@bounda-dev/core": patch
---

A rebuild of a read model whose view marks no field personal now records the layout it wrote its rows under, as it does for any other. Before, the table kept the mark of the last personal layout, so a later deploy marking the same field personal again took the rows for sealed and left the values the rebuild wrote in the clear.
