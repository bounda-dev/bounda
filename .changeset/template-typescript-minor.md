---
"create-bounda": patch
---

A new project keeps TypeScript on the minor `bounda generate` works with. It asked for `^7.0.2`, which installs TypeScript 7.1: there the generator says TypeScript 7 is not installed and leaves an inferred state untyped. In a project that already has 7.1, set `"typescript": "~7.0.2"` and install again.
