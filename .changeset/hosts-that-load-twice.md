---
"@bounda-dev/core": minor
"@bounda-dev/react-router": patch
---

`@bounda-dev/core/host`, for a package that ties Bounda to a web framework, gains two things. `createHostedApps` takes `takeover: false`, with which a call serves the apps an earlier one under the same key runs instead of stopping them: for a framework that evaluates a module more than once per process. And `actAs` gives the client a request is served with, acting as who the host names, and records in the host log a request whose actor cannot be named. `@bounda-dev/react-router` does what it did.
