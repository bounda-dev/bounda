---
"@bounda-dev/core": patch
---

The retention sweep and `unrestrict` do what they did; what changes is how they ask the stores. A bound or a ground they do not set now reaches `listIdle`, `countIdle`, `listDue`, `countDue`, `listRetained` and the person store's `unrestrict` as `undefined` where it was left out, and `activeBefore`, `releasedBy` and `ground` say in their types that they take it. The stores of this repository read both alike already; a store of your own that tells a property left out from one that is `undefined` must read them alike too.
