import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build, cleanUp, install, ON_BUN, type Served, serve } from "./test-support/next-app.ts";

// The form as a browser without JavaScript sends it, which Next.js answers with the page.
const formOf = async (url: string): Promise<FormData> => {
  const page = await (await fetch(`${url}/checkout`)).text();
  const form = new FormData();
  for (const [input] of page.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
    const attribute = (name: string): string =>
      (new RegExp(` ${name}="([^"]*)"`).exec(input)?.[1] ?? "").replaceAll("&quot;", '"');
    form.set(attribute("name"), attribute("value"));
  }
  return form;
};

describe.skipIf(ON_BUN)("a form of a Next.js app", () => {
  let database: string;
  let server: Served;

  const submit = (form: FormData): Promise<Response> =>
    fetch(`${server.url}/checkout`, {
      method: "POST",
      headers: { origin: server.url },
      body: form,
      redirect: "manual",
    });

  const ordersOf = (product: string): number => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const row = db
        .prepare(
          "select count(*) as count from bounda_events where type = 'OrderPlaced' and payload like ?",
        )
        .get(`%"${product}"%`);
      return Number(row?.count);
    } finally {
      db.close();
    }
  };

  beforeAll(async () => {
    const app = await install();
    database = join(app, "app.db");
    await build(app, { bundler: "--turbopack", database });
    server = await serve(app, "start", database);
  }, 180_000);
  afterAll(cleanUp);

  it("shows beside the field what failure says of it, and logs no error", async () => {
    const form = await formOf(server.url);
    form.set("product", "");
    const answer = await submit(form);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toMatch(/<p role="alert">[^<]*Too small/);
    expect(server.output()).not.toContain("ValidationError");
  });

  it("places one order however many times it is sent, by the key its action passes", async () => {
    const form = await formOf(server.url);
    form.set("product", "coffee");
    const [first, second] = [await submit(form), await submit(form)];
    expect(first.status).toBe(303);
    expect(second.headers.get("location")).toBe(first.headers.get("location"));
    expect(ordersOf("coffee")).toBe(1);
  });

  it("runs once a command whose request comes again with its Idempotency-Key", async () => {
    const url = `${server.url}/api/orders/${crypto.randomUUID()}`;
    const put = (product: string): Promise<Response> =>
      fetch(url, {
        method: "PUT",
        headers: { "Idempotency-Key": "req-1" },
        body: JSON.stringify({ product }),
      });
    expect((await put("tea")).status).toBe(204);
    expect((await put("tea")).status).toBe(204);
    expect(ordersOf("tea")).toBe(1);
    const conflict = await put("milk");
    expect(conflict.status).toBe(422);
    expect(await conflict.json()).toEqual({
      message: expect.stringContaining("already used"),
      errors: {},
    });
  });
});
