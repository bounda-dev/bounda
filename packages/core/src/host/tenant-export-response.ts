import type { BoundaClient } from "../kernel/app.ts";
import { tenantExportJsonLines } from "../kernel/personal-data/tenant-export-json.ts";

export interface TenantExportResponseFunction {
  (
    client: Pick<BoundaClient, "exportTenant">,
    tenant: string,
    init?: ResponseInit,
  ): Promise<Response>;
}

/**
 * The tenant's export as a response for a route to return, for the controller to take its data back
 * (article 28(3)(g) of the GDPR): the JSON Lines of `tenantExportJsonLines`, streamed as they are
 * read, to be saved as `tenant-export.jsonl`, never cached. A refusal rejects before the response
 * is made, for the route's error handling; one that comes later, as `ConcurrencyError` when the
 * stream moved while it read, cuts the body short of its `end` line, which `readTenantExport`
 * refuses. `init` adds to the response, its headers over these. Guard the route: it hands out
 * every person's data.
 *
 * ```ts
 * return tenantExportResponse(app.as("operator-7"), "acme");
 * ```
 */
export const tenantExportResponse: TenantExportResponseFunction = async (
  client,
  tenant,
  init = {},
) => {
  const parts = await client.exportTenant(tenant);
  const headers = new Headers({
    "content-type": "application/jsonl; charset=utf-8",
    "content-disposition": 'attachment; filename="tenant-export.jsonl"',
    "cache-control": "no-store",
  });
  for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
  return new Response(tenantExportJsonLines(parts), { ...init, headers });
};
