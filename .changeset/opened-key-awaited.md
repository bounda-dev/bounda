---
"@bounda-dev/core": patch
---

On Cloudflare, forgetting a tenant while its object reads events no longer reports an unhandled rejection. The `TenantForgottenError` was already handled; workerd reported it before the runtime awaited it.
