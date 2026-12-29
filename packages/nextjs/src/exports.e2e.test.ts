import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readTenantExport } from "@bounda-dev/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build, cleanUp, install, ON_BUN, type Served, serve } from "./test-support/next-app.ts";

// Random, so that compressed it is still more than what a connection buffers: until the body is
// read, the server cannot have read the export to its end.
const NOTE = `Ring twice. ${randomBytes(150_000).toString("base64")}`;
const ORDERS = 45;

const FILES: Readonly<Record<string, string>> = {
  "bounda.personal-data.ts": `import type { PersonalData } from "./.bounda/types";

export const laws = ["gdpr"] satisfies PersonalData.Laws;

export const categories = {
  delivery: {
    basis: "contract",
    retention: "1y",
    purposes: ["Deliver what the customer orders"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;

export const automatedDecisions = {} satisfies PersonalData.AutomatedDecisions;
`,
  "bounda.config.ts": `import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

const location = "eu";

export default defineConfig(({ tenant }) => {
  const store = (name: string) =>
    sqlite({ path: \`\${process.env.BOUNDA_DB}-\${tenant}-\${name}.db\`, location });
  return {
    storage: store("app"),
    runtime: {
      personalData: {
        keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location }),
        tenantKeys: store("keys"),
        forgetLedger: { store: store("ledger") },
      },
    },
  };
});
`,
  "lib/bounda.ts": `import { createBounda } from "@bounda-dev/nextjs/server";
import { cookies } from "next/headers";

export const bounda = createBounda({
  tenant: async () => (await cookies()).get("tenant")?.value ?? "",
  tenantApps: { max: 1 },
});
`,
  "domain/order/order-placed.ts": `import type { Event } from "./+types/order-placed";

export const payload = ({ z, person, personal, notPersonal }: Event.PayloadArgs) =>
  z.object({
    product: notPersonal(z.string()),
    customerId: person(z.string()),
    note: personal(z.string(), { category: "delivery" }),
  });

export const begin = () => ({ status: "placed" as "placed" | "confirmed" });
`,
  "domain/order/commands/place-order.ts": `import type { Command } from "./+types/place-order";

export const payload = ({ z, person, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.uuid()),
    product: notPersonal(z.string().min(1)),
    customerId: person(z.string().min(1)).default("nobody"),
    note: personal(z.string(), { category: "delivery" }).default(""),
  });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { product, customerId, note } = command.payload;
  return [events.orderPlaced({ product, customerId, note })];
};
`,
  "read/orders/view.ts": `import type { View } from "./+types/view";

export const holdsPersonalData = false;

export const fields = ({ f }: View.FieldsArgs) => ({
  orderId: f.string().primaryKey().notPersonal(),
  product: f.string().notPersonal(),
  placedBy: f.string().notPersonal(),
});
`,
  "app/api/people/[personId]/route.ts": `import { failure, personalDataExportResponse } from "@bounda-dev/nextjs/server";
import { bounda } from "@/lib/bounda";

type Context = RouteContext<"/api/people/[personId]">;

export const GET = async (_request: Request, { params }: Context) =>
  personalDataExportResponse(bounda.as("dpo"), (await params).personId);

export const POST = async (request: Request, { params }: Context) => {
  const { personId: customerId } = await params;
  const { orders, note } = (await request.json()) as { orders: number; note: string };
  for (let order = 0; order < orders; order += 1) {
    await bounda.commands.placeOrder({
      orderId: crypto.randomUUID(),
      product: "tea",
      customerId,
      note,
    });
  }
  return new Response(null, { status: 204 });
};

export const DELETE = async (_request: Request, { params }: Context) => {
  try {
    await bounda.as("dpo").forget((await params).personId);
  } catch (error) {
    return Response.json(failure(error), { status: 422 });
  }
  return new Response(null, { status: 204 });
};
`,
  "app/api/tenants/[tenant]/route.ts": `import { failure, tenantExportResponse } from "@bounda-dev/nextjs/server";
import { bounda } from "@/lib/bounda";

type Context = RouteContext<"/api/tenants/[tenant]">;

export const GET = async (_request: Request, { params }: Context) => {
  try {
    return await tenantExportResponse(bounda.as("operator-7"), (await params).tenant);
  } catch (error) {
    return Response.json(failure(error), { status: 409 });
  }
};

export const PUT = async (_request: Request, { params }: Context) => {
  await bounda.as("operator-7").freezeTenant((await params).tenant);
  return new Response(null, { status: 204 });
};
`,
};

const installWithPersonalData = async (): Promise<string> => {
  const app = await install();
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(app, path)), { recursive: true });
    await writeFile(join(app, path), text);
  }
  const masterKey = randomBytes(32).toString("base64");
  await writeFile(join(app, ".env"), `BOUNDA_MASTER_KEY=${masterKey}\n`);
  return app;
};

const ask = (
  { url }: Served,
  tenant: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> =>
  fetch(`${url}/api/${path}`, { ...init, headers: { cookie: `tenant=${tenant}` } });

const order = async (server: Served, tenant: string, personId: string, orders: number) => {
  const body = JSON.stringify({ orders, note: NOTE });
  const answer = await ask(server, tenant, `people/${personId}`, { method: "POST", body });
  expect(answer.status).toBe(204);
};

interface Exported {
  readonly personId: string;
  readonly events: readonly { readonly data: Readonly<Record<string, unknown>> }[];
}

afterAll(cleanUp);

describe.skipIf(ON_BUN).each(["--turbopack", "--webpack"])(
  "the exports of a Next.js app built with %s",
  (bundler) => {
    let server: Served;

    beforeAll(async () => {
      const app = await installWithPersonalData();
      const database = join(app, "app");
      await build(app, { bundler, database });
      server = await serve(app, "start", database);
      await order(server, "acme", "ada", ORDERS);
    }, 180_000);

    it("hand a person their data whole, to save and never cached, though another tenant takes their app's place", async () => {
      const response = await ask(server, "acme", "people/ada");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-disposition")).toBe(
        'attachment; filename="personal-data.json"',
      );
      // No more than one app runs, and the download holds acme's.
      const elsewhere = (await (await ask(server, "globex", "people/ada")).json()) as Exported;
      expect(elsewhere.events).toEqual([]);
      const exported = (await response.json()) as Exported;
      expect(exported.personId).toBe("ada");
      expect(exported.events).toHaveLength(ORDERS);
      expect(JSON.stringify(exported.events[0])).toContain(NOTE);
    });

    it("cut the download of a person forgotten while it is read, which never looks whole", async () => {
      const response = await ask(server, "acme", "people/ada");
      expect(response.status).toBe(200);
      expect((await ask(server, "acme", "people/ada", { method: "DELETE" })).status).toBe(204);
      await expect(response.text()).rejects.toThrow("terminated");
      await expect.poll(server.output, { timeout: 10_000 }).toContain("CONCURRENCY_CONFLICT");
      expect(server.output()).not.toContain("Ring twice");
    });

    it("hand a frozen tenant back whole, and refuse one that is not frozen or another's", async () => {
      await order(server, "initech", "ada", 2);
      expect((await ask(server, "initech", "tenants/initech")).status).toBe(409);
      expect((await ask(server, "initech", "tenants/initech", { method: "PUT" })).status).toBe(204);
      expect((await ask(server, "initech", "tenants/acme")).status).toBe(409);
      const response = await ask(server, "initech", "tenants/initech");
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-disposition")).toBe(
        'attachment; filename="tenant-export.jsonl"',
      );
      if (response.body === null) throw new Error("no body");
      const kinds: string[] = [];
      for await (const part of readTenantExport(response.body)) kinds.push(part.kind);
      expect(kinds.filter((kind) => kind === "event").length).toBeGreaterThanOrEqual(2);
      expect(kinds.at(-1)).toBe("end");
    });
  },
);
