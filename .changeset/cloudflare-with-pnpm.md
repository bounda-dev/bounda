---
"create-bounda": patch
---

**A new Cloudflare project installs with pnpm.** `pnpm create bounda my-app --runtime cloudflare`, with or without React Router, ended in "install failed", and so did every `pnpm install` after it, because pnpm 11 and later stop at an install script nobody allowed. The project now brings a `pnpm-workspace.yaml` that allows the two that Wrangler needs, `esbuild` and `workerd`, and no other. In a project you already have, `pnpm approve-builds` writes the same. When a pnpm workspace of yours includes the project, the file is not written, since pnpm reads only the one at the root: run `pnpm approve-builds` there.
