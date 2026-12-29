import { randomUUID } from "node:crypto";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { ConfigurationError, silentLogger } from "@bounda-dev/core";
import { contractFields, pendingEvent } from "@bounda-dev/core/adapter/testing";
import postgres, { type Sql } from "postgres";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { type PostgresqlAdapter, type PostgresqlOptions, postgresql } from "./index.ts";
import { startTestDatabase } from "./test-support.ts";

const testDatabase = await startTestDatabase();
const url = testDatabase?.url ?? "";
const closers: (() => Promise<unknown>)[] = [];
let schemas = 0;

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

afterAll(() => testDatabase?.close());

const newSchema = (): string => {
  schemas += 1;
  return `landed_${schemas}`;
};

type Parameters = Readonly<Record<string, string>>;

interface Pooler {
  readonly url: string;
  readonly port: number;
  readonly asked: readonly Parameters[];
  readonly open: () => number;
}

// The startup message: its length, the protocol version, then names and values ended by a zero.
const parametersOf = (message: Buffer): Parameters => {
  const parts = message.subarray(8).toString("utf8").split("\0");
  const parameters: Record<string, string> = {};
  for (let at = 0; parts[at]; at += 2) parameters[String(parts[at])] = String(parts[at + 1]);
  return parameters;
};

const startupMessage = (version: Buffer, parameters: Parameters): Buffer => {
  const body = Buffer.from(`${Object.entries(parameters).flat().join("\0")}\0\0`);
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 8);
  return Buffer.concat([length, version, body]);
};

const refusalMessage = (code: string, text: string): Buffer => {
  const body = Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${text}\0\0`);
  const length = Buffer.alloc(5);
  length.write("E");
  length.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([length, body]);
};

// What stands before the server in a hosted PostgreSQL: it passes everything on but the startup
// parameters it drops in silence, and refuses the connections `refuse` has a code for.
const pooler = async ({
  drops,
  refuse = () => undefined,
}: {
  readonly drops: readonly string[];
  readonly refuse?: (parameters: Parameters) => string | undefined;
}): Promise<Pooler> => {
  const target = new URL(url);
  const asked: Parameters[] = [];
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("error", () => undefined);
    client.once("data", (first: Buffer) => {
      const parameters = parametersOf(first);
      asked.push(parameters);
      const code = refuse(parameters);
      if (code !== undefined) {
        client.end(refusalMessage(code, "refused by the pooler"));
        return;
      }
      const upstream = connect(Number(target.port), target.hostname);
      upstream.on("error", () => client.destroy());
      upstream.write(
        startupMessage(
          first.subarray(4, 8),
          Object.fromEntries(Object.entries(parameters).filter(([name]) => !drops.includes(name))),
        ),
      );
      client.pipe(upstream).pipe(client);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        for (const client of clients) client.destroy();
      }),
  );
  const { port } = server.address() as AddressInfo;
  const proxied = new URL(url);
  proxied.hostname = "127.0.0.1";
  proxied.port = String(port);
  return { url: proxied.toString(), port, asked, open: () => clients.size };
};

const direct = (): Sql => {
  const sql = postgres(url, { max: 1, onnotice: () => undefined });
  closers.push(() => sql.end({ timeout: 5 }));
  return sql;
};

const schemasWithTables = async (prefix = "bounda_"): Promise<readonly string[]> =>
  (
    await direct()`SELECT DISTINCT "schemaname" FROM pg_tables WHERE starts_with("tablename", ${prefix}) ORDER BY 1`
  ).map(({ schemaname }) => String(schemaname));

const openStorage = async (adapter: PostgresqlAdapter) => {
  const storage = await adapter.createStorage();
  closers.push(storage.close);
  return storage;
};

const dropping = { drops: ["search_path"] };

describe.skipIf(testDatabase === null)("the schema a connection lands in", () => {
  it("keeps two tenants apart, at once, behind a pooler that drops `search_path`", async () => {
    const { url, open } = await pooler(dropping);
    const tenants = [newSchema(), newSchema()];
    const storages = await Promise.all(
      tenants.map((schema) => openStorage(postgresql({ url, schema, maxConnections: 2 }))),
    );
    await Promise.all(
      storages.map(({ eventStore }, at) =>
        eventStore.append({
          aggregateType: "order",
          aggregateId: "o-1",
          expectedVersion: 0,
          events: [
            pendingEvent({ aggregateId: "o-1", version: 1, payload: { tenant: tenants[at] } }),
          ],
        }),
      ),
    );
    for (const [at, { eventStore }] of storages.entries()) {
      const { events } = await eventStore.load({ aggregateType: "order", aggregateId: "o-1" });
      expect(events.map(({ payload }) => payload)).toEqual([{ tenant: tenants[at] }]);
    }
    expect(await schemasWithTables()).toEqual(expect.arrayContaining(tenants));
    expect(await schemasWithTables()).not.toContain("public");
    // The pool that landed elsewhere is not left open.
    expect(open()).toBeLessThanOrEqual(4);
    await Promise.all(storages.map(({ close }) => close()));
    closers.splice(-tenants.length);
    await expect.poll(open).toBe(0);
  });

  it("asks a server that takes `search_path` for nothing else", async () => {
    const { url, asked } = await pooler({ drops: [] });
    for (const schema of [newSchema(), "public"]) {
      const storage = await openStorage(postgresql({ url, schema, tablePrefix: "plain_" }));
      await storage.close();
      closers.pop();
      expect(asked.at(-1)).toMatchObject({ search_path: schema });
    }
    expect(asked.every((parameters) => !("options" in parameters))).toBe(true);
  });

  it("asks one that drops `search_path` for nothing else when the schema is its own default", async () => {
    const { url, asked } = await pooler(dropping);
    await openStorage(postgresql({ url, tablePrefix: "default_" }));
    expect(asked.every((parameters) => !("options" in parameters))).toBe(true);
  });

  it("keeps the options the URL brings, and takes the server in parts too", async () => {
    const { url, port, asked } = await pooler(dropping);
    const schema = newSchema();
    const from = new URL(url);
    from.searchParams.set("options", "-c statement_timeout=54321");
    from.searchParams.set("application_name", "shop");
    const model = await postgresql({ url: from.toString(), schema }).createReadModel({
      name: "orders",
      fields: contractFields,
      logger: silentLogger,
    });
    closers.push(model.close);
    const sql = model.client.raw as Sql;
    expect((await sql`SHOW statement_timeout`)[0]).toEqual({ statement_timeout: "54321ms" });
    expect((await sql`SHOW search_path`)[0]).toEqual({ search_path: schema });
    expect(asked.at(-1)).toMatchObject({ application_name: "shop" });

    const parts: PostgresqlOptions = {
      host: "127.0.0.1",
      port,
      database: from.pathname.slice(1),
      user: from.username,
      password: from.password,
    };
    const other = newSchema();
    await openStorage(postgresql({ ...parts, schema: other }));
    expect(await schemasWithTables()).toContain(other);
  });

  it("refuses to start, and writes nothing, where the schema cannot be had", async () => {
    const schema = newSchema();
    const deaf = await pooler({ drops: ["search_path", "options"] });
    const adapter = postgresql({ url: deaf.url, schema, tablePrefix: "refused_" });
    const refusal = new ConfigurationError(
      `The connection to PostgreSQL uses schema "public" instead of "${schema}": the server, or a connection pooler before it, ignores the schema a connection asks for, or the URL or the role names another. Bounda does not start, so that no table of "${schema}" lands elsewhere. Connect to the server directly and leave \`search_path\` out of the URL; if your tables are in another schema, name it in \`schema\``,
    );
    await expect(adapter.createStorage()).rejects.toThrow(refusal);
    await expect(adapter.migrate(["storage"])).rejects.toThrow(refusal);
    // Refused by code: feature_not_supported and protocol_violation.
    for (const code of ["0A000", "08P01"]) {
      const { url } = await pooler({
        ...dropping,
        refuse: ({ options }) => (options === undefined ? undefined : code),
      });
      const failure = await postgresql({ url, schema, tablePrefix: "refused_" })
        .createStorage()
        .catch((error: unknown) => error);
      expect(failure).toEqual(refusal);
      expect(failure).toMatchObject({ cause: { code } });
    }
    expect(await schemasWithTables("refused_")).toEqual([]);
    await expect.poll(deaf.open).toBe(0);
  });

  it("refuses a schema other than the one the URL's own `search_path` names", async () => {
    await expect(
      postgresql({ url: `${url}?search_path=public`, schema: newSchema() }).createStorage(),
    ).rejects.toThrow(ConfigurationError);
  });

  it("gets its schema where the server's own default is none", async () => {
    const { url } = await pooler(dropping);
    const sql = direct();
    // Roles belong to the server, which other runs may share.
    const role = `nowhere_${randomUUID().replaceAll("-", "")}`;
    await sql.unsafe(`CREATE ROLE ${role} LOGIN SUPERUSER PASSWORD 'p'`);
    closers.push(() => sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`));
    await sql.unsafe(`ALTER ROLE ${role} SET search_path = missing`);
    const from = new URL(url);
    from.username = role;
    from.password = "p";
    const schema = newSchema();
    await openStorage(postgresql({ url: from.toString(), schema }));
    expect(await schemasWithTables()).toContain(schema);
    const obeyed = await pooler({ drops: [] });
    await expect(
      postgresql({ url: `${obeyed.url}?search_path=missing`, schema }).createStorage(),
    ).rejects.toThrow(`uses no schema instead of "${schema}"`);
    // Nobody chose another here, so `public` is asked for too.
    await openStorage(postgresql({ url: from.toString(), tablePrefix: "unnamed_" }));
    expect(await schemasWithTables("unnamed_")).toEqual(["public"]);
  });

  it("refuses, instead of moving to `public`, an app whose URL chose another schema", async () => {
    const { url, asked } = await pooler(dropping);
    const schema = newSchema();
    await direct().unsafe(`CREATE SCHEMA ${schema}`);
    const from = `${url}?options=-c%20search_path%3D${schema}`;
    await expect(postgresql({ url: from, tablePrefix: "moved_" }).createStorage()).rejects.toThrow(
      `uses schema "${schema}" instead of "public"`,
    );
    expect(asked.map(({ options }) => options)).toEqual([`-c search_path=${schema}`]);
    await openStorage(postgresql({ url: from, schema, tablePrefix: "moved_" }));
    expect(await schemasWithTables("moved_")).toEqual([schema]);
    await openStorage(postgresql({ url: from, schema: "public", tablePrefix: "named_" }));
    expect(await schemasWithTables("named_")).toEqual(["public"]);
  });

  it("takes a URL whose `search_path` starts with the schema before it exists", async () => {
    for (const rest of ['"', '",missing']) {
      const schema = newSchema();
      const from = `${url}?search_path=${encodeURIComponent(`"${schema}${rest}`)}`;
      await openStorage(postgresql({ url: from, schema }));
      expect(await schemasWithTables()).toContain(schema);
    }
  });

  it("refuses a URL that names the schema before another that exists, which holds until it is created", async () => {
    const schema = newSchema();
    await expect(
      postgresql({ url: `${url}?search_path=${schema},public`, schema }).createStorage(),
    ).rejects.toThrow(`uses schema "public" instead of "${schema}"`);
  });

  it("refuses a name PostgreSQL would read as another schema", async () => {
    const taken = newSchema();
    await openStorage(postgresql({ url, schema: taken }));
    await expect(postgresql({ url, schema: taken.toUpperCase() }).createStorage()).rejects.toThrow(
      "is not a valid SQL identifier",
    );
  });

  it("checks a forget ledger and a tenant key store on their first use, and again after a failure", async () => {
    let down = true;
    const { url, asked } = await pooler({
      ...dropping,
      refuse: ({ options }) => (down && options !== undefined ? "57P03" : undefined),
    });
    const schema = newSchema();
    const adapter = postgresql({ url, schema });
    const ledger = await adapter.createForgetLedger({ tenant: "acme" });
    const keys = await adapter.createTenantKeyStore();
    closers.push(
      async () => ledger.close?.(),
      async () => keys.close?.(),
    );
    expect(asked).toEqual([]);
    // Not a refusal of the parameter, so the server's own error.
    await expect(ledger.append([])).rejects.toMatchObject({ code: "57P03" });
    down = false;
    await ledger.append([]);
    expect(await keys.get("acme")).toBeNull();
    expect(await schemasWithTables()).toContain(schema);
  });

  it("leaves no connection when it is closed while it asks", async () => {
    const { url, open } = await pooler(dropping);
    const adapter = postgresql({ url, schema: newSchema() });
    const ledger = await adapter.createForgetLedger({ tenant: "acme" });
    const appending = ledger.append([]).catch((error: unknown) => error);
    await ledger.close?.();
    expect(await appending).toMatchObject({ code: "CONNECTION_ENDED" });
    await expect.poll(open).toBe(0);
  });
});
