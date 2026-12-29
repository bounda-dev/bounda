---
"@bounda-dev/core": minor
"@bounda-dev/react-router": patch
---

`@bounda-dev/core/host`, for a package that ties Bounda to a web framework, gains `tenantOfRequest` and `actorOfRequest`: which tenant a request reaches and who makes it, a request that names neither as it should recorded in the host log and refused. `@bounda-dev/react-router` stands on them, and when `tenant` gives something that is no name, such as a whole session, the error says its type and no longer quotes it.
