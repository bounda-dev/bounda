---
"@bounda-dev/core": patch
---

An event of a failed process that is given up once its commits keep finding the instance moved no longer logs `process event parked behind a failure`. Nothing was parked: what committed is its dead letter, which is logged as such.
