import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createApp, type DeadLetter, silentLogger } from "@bounda-dev/core";
import { loadProject } from "@bounda-dev/core/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXIT_CONVENTION, EXIT_FAILURE, EXIT_OK, runCli } from "./run.ts";

const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "../..");
const run = promisify(execFile);

// A shop whose order meets, at once, one failure of each kind the command tells apart.
const FILES = {
  "bounda.config.ts": `import { defineConfig } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";
export default defineConfig({
  storage: memory(),
  runtime: { policies: { retry: { strategy: "fixed", baseDelay: "1ms", maxAttempts: 1 } } },
});
`,
  "bounda.personal-data.ts": `import type { PersonalData } from "./.bounda/types";
export const laws = ["gdpr"] satisfies PersonalData.Laws;
export const categories = {
  contact: {
    basis: "contract",
    retention: "1y",
    purposes: ["Write to the customer"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;
export const automatedDecisions = {} satisfies PersonalData.AutomatedDecisions;
`,
  "app/domain/order/order-placed.ts": `import type { Event } from "./+types/order-placed";
export const payload = ({ z, person, personal }: Event.PayloadArgs) =>
  z.object({ customerId: person(z.string()), email: personal(z.string(), { category: "contact" }) });
export const begin = () => ({ status: "placed" as const });
`,
  "app/domain/order/commands/place-order.ts": `import type { Command } from "./+types/place-order";
export const payload = ({ z, person, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.string()),
    customerId: person(z.string()),
    email: personal(z.string(), { category: "contact" }),
  });
export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { customerId, email } = command.payload;
  return [events.orderPlaced({ customerId, email })];
};
`,
  "app/domain/order/gateway.ts": `import type { Port } from "./+types/gateway";
export interface Gateway {
  readonly intents: { create(orderId: string): Promise<{ readonly url: string }> };
}
export const returnsPersonalData = false satisfies Port.ReturnsPersonalData;
`,
  "app/domain/order/infrastructure/gateway/live.ts": `import type { Gateway } from "../../gateway.ts";
export default { intents: { create: async () => ({ url: "nowhere" }) } } satisfies Gateway;
`,
  "app/domain/order/notifier.ts": `export interface Notifier {
  (orderId: string): Promise<void>;
}
`,
  "app/domain/order/infrastructure/notifier/live.ts": `import type { Notifier } from "../../notifier.ts";
export default (async () => {
  throw new RangeError("mailbox full");
}) satisfies Notifier;
`,
  "app/domain/order/policies/greet-on-order-placed.ts": `import type { Policy } from "./+types/greet-on-order-placed";
export const handler = async ({ event }: Policy.HandlerArgs) => {
  const domain = event.payload.email?.split("@")[1] as string;
  domain.toUpperCase();
};
`,
  "app/domain/order/policies/spot-on-order-placed.ts": `import type { Policy } from "./+types/spot-on-order-placed";
export const handler = async ({ event }: Policy.HandlerArgs) => {
  if (event.payload.email === "ana-at-example") throw new Error("spotted");
};
`,
  "app/domain/order/policies/confirm-on-order-placed.ts": `import type { Policy } from "./+types/confirm-on-order-placed";
export const handler = async ({ event, notifier }: Policy.HandlerArgs) => {
  await notifier(event.aggregateId);
};
`,
  "app/domain/order/policies/charge-on-order-placed.ts": `import { ValidationError } from "@bounda-dev/core";
import type { Policy } from "./+types/charge-on-order-placed";
export const handler = async ({ event, gateway }: Policy.HandlerArgs) => {
  const { url } = await gateway.intents.create(event.aggregateId);
  if (!URL.canParse(url)) throw new ValidationError("no page to pay on", []);
};
`,
  "vitest.config.ts": `export default { test: { include: ["tests/**/*.ts"] } };
`,
  "tsconfig.json": JSON.stringify({
    compilerOptions: {
      strict: true,
      module: "esnext",
      target: "es2024",
      moduleResolution: "bundler",
      verbatimModuleSyntax: true,
      erasableSyntaxOnly: true,
      noEmit: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      types: [],
      skipLibCheck: true,
    },
    include: ["app", "tests", "bounda.*.ts"],
  }),
} as const;

const WRITTEN = {
  greet: "tests/greet.test.ts",
  spot: "tests/deep/spot.test.ts",
  confirm: "tests/confirm.ts",
  charge: "tests/charge.spec.ts",
} as const;
type Policy = keyof typeof WRITTEN;

interface Ran {
  readonly status: string;
  readonly message: string;
}

describe("bounda reproduce", () => {
  let root: string;
  const letters = new Map<string, DeadLetter>();

  const cli = async (...argv: readonly string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli({
      argv,
      cwd: root,
      stdout: { write: (text) => out.push(text) },
      stderr: { write: (text) => err.push(text) },
    });
    return { code, stdout: out.join(""), stderr: err.join("") };
  };

  const idOf = (policy: Policy): string => {
    const id = letters.get(`order.${policy}OnOrderPlaced`)?.id;
    if (id === undefined) throw new Error(`${policy} left no dead letter`);
    return id;
  };

  const vitest = async (): Promise<Readonly<Record<string, Ran>>> => {
    const report = join(root, "report.json");
    await run(
      process.execPath,
      [
        join(packageRoot, "node_modules/vitest/vitest.mjs"),
        "run",
        "--root",
        root,
        "--reporter=json",
        `--outputFile=${report}`,
      ],
      { cwd: root },
      // It ends in failure, as the tests are written to.
    ).catch(() => undefined);
    const { testResults } = JSON.parse(await readFile(report, "utf8")) as {
      readonly testResults: readonly {
        readonly message: string;
        readonly assertionResults: readonly {
          readonly title: string;
          readonly status: string;
          readonly failureMessages: readonly string[];
        }[];
      }[];
    };
    return Object.fromEntries(
      testResults.flatMap(({ message, assertionResults }) =>
        assertionResults.length === 0
          ? [["none", { status: "failed", message }]]
          : assertionResults.map(({ title, status, failureMessages }) => [
              title,
              { status, message: failureMessages.join("\n") },
            ]),
      ),
    );
  };

  beforeAll(async () => {
    // Inside this package, whose dependencies it finds: on Windows neither TypeScript nor Vite found
    // them through a junction from the temporary directory.
    await mkdir(join(packageRoot, ".vitest"), { recursive: true });
    root = await mkdtemp(join(packageRoot, ".vitest/reproduce-"));
    for (const [path, content] of Object.entries(FILES)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    expect(await cli("generate")).toMatchObject({ code: EXIT_OK });
    const project = await loadProject({ root, logger: silentLogger });
    const app = await createApp({ ...project, logger: silentLogger });
    const commands = app.commands as Record<string, (payload: unknown) => Promise<unknown>>;
    await commands.placeOrder?.({
      orderId: "o-1",
      customerId: "customer-ana",
      email: "ana-at-example",
    });
    await app.runUntilIdle();
    for (const letter of await app.deadLetters.list()) letters.set(letter.handler, letter);
    await app.stop();
  });

  afterAll(() => rm(root, { recursive: true, force: true }));

  it("writes tests that type-check and fail as each handler did, with nobody's data in them", async () => {
    const said: Partial<Record<Policy, string>> = {};
    for (const policy of Object.keys(WRITTEN) as Policy[]) {
      const written = await cli("reproduce", idOf(policy), "--output", WRITTEN[policy]);
      expect(written, policy).toMatchObject({ code: EXIT_OK });
      said[policy] = written.stdout.replaceAll(root, "").replaceAll("\\", "/");
    }
    expect(said).toMatchInlineSnapshot(`
      {
        "charge": "wrote /tests/charge.spec.ts
      and its history, /tests/charge.json
      The handler failed with ValidationError (VALIDATION_FAILED) for what these ports answered, which is not stored: order.gateway.intents.create.
      Write what they answered in the test.
      ",
        "confirm": "wrote /tests/confirm.ts
      and its history, /tests/confirm.json
      It fails as the handler did, RangeError, when these ports fail with it: order.notifier.
      ",
        "greet": "wrote /tests/greet.test.ts
      and its history, /tests/greet.json
      It fails as the handler did: TypeError.
      ",
        "spot": "wrote /tests/deep/spot.test.ts
      and its history, /tests/deep/spot.json
      It does not fail: the handler failed with Error, and goes through on what was captured.
      It may depend on the exact value of a field the file replaces: order.OrderPlaced.email.
      ",
      }
    `);

    const files = await readdir(join(root, "tests"), { recursive: true });
    expect(files.map((file) => file.replaceAll("\\", "/")).toSorted()).toMatchInlineSnapshot(`
      [
        "charge.json",
        "charge.spec.ts",
        "confirm.json",
        "confirm.ts",
        "deep",
        "deep/spot.json",
        "deep/spot.test.ts",
        "greet.json",
        "greet.test.ts",
      ]
    `);
    for (const file of files.filter((name) => name.includes("."))) {
      const text = await readFile(join(root, "tests", file), "utf8");
      expect(text, file).not.toMatch(/ana-at-example|customer-ana|mailbox full|spotted/);
    }

    await run(
      process.execPath,
      [join(repoRoot, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.json")],
      { cwd: root },
    ).catch(({ stdout }) => expect(stdout).toBe(""));

    const ran = await vitest();
    expect(ran).toMatchObject({
      "order.greetOnOrderPlaced handles OrderPlaced": {
        status: "failed",
        message: expect.stringMatching(
          // As Node and Bun put it.
          /TypeError: (?:Cannot read properties of undefined|undefined is not an object)/,
        ),
      },
      "order.spotOnOrderPlaced handles OrderPlaced": { status: "passed" },
      "order.confirmOnOrderPlaced handles OrderPlaced": {
        status: "failed",
        message: expect.stringContaining("RangeError: The port failed, as this double of it does"),
      },
      "order.chargeOnOrderPlaced handles OrderPlaced": { status: "failed" },
    });
    expect(await readFile(join(root, WRITTEN.confirm), "utf8")).toMatchInlineSnapshot(`
      "import { createTestApp } from "@bounda-dev/core/testing";
      import { it } from "vitest";
      // @ts-ignore
      import { registry } from "../.bounda/registry.ts";
      import reproduction from "./confirm.json" with { type: "json" };

      // It fails as the handler did, RangeError, when these ports fail with it: order.notifier.
      it("order.confirmOnOrderPlaced handles OrderPlaced", async () => {
        const { app } = await createTestApp({ registry, reproduction });
        try {
          await app.deadLetters.retry(reproduction.letter.id);
        } finally {
          await app.stop();
        }
      });
      "
    `);
    expect(await readFile(join(root, WRITTEN.charge), "utf8")).toMatchInlineSnapshot(`
      "import { createTestApp } from "@bounda-dev/core/testing";
      import { it } from "vitest";
      // @ts-ignore
      import { registry } from "../.bounda/registry.ts";
      import reproduction from "./charge.json" with { type: "json" };

      // The handler failed with ValidationError (VALIDATION_FAILED) for what these ports answered, which is not stored: order.gateway.intents.create.
      // Write what they answered in the test.
      it("order.chargeOnOrderPlaced handles OrderPlaced", async () => {
        const { app } = await createTestApp({
          registry,
          reproduction,
          ports: {
            order: {
              // gateway: { intents.create }
            },
          },
        });
        try {
          await app.deadLetters.retry(reproduction.letter.id);
        } finally {
          await app.stop();
        }
      });
      "
    `);
    expect(await readFile(join(root, WRITTEN.spot), "utf8")).toMatchInlineSnapshot(`
      "import { createTestApp } from "@bounda-dev/core/testing";
      import { it } from "vitest";
      // @ts-ignore
      import { registry } from "../../.bounda/registry.ts";
      import reproduction from "./spot.json" with { type: "json" };

      // It does not fail: the handler failed with Error, and goes through on what was captured.
      // It may depend on the exact value of a field the file replaces: order.OrderPlaced.email.
      it("order.spotOnOrderPlaced handles OrderPlaced", async () => {
        const { app } = await createTestApp({ registry, reproduction });
        try {
          await app.deadLetters.retry(reproduction.letter.id);
        } finally {
          await app.stop();
        }
      });
      "
    `);
  }, 120_000);

  it("names the test after the letter in tests/, and writes over nothing", async () => {
    const id = idOf("greet");
    const test = join(root, `tests/reproduce-${id}.test.ts`);
    const data = join(root, `tests/reproduce-${id}.json`);
    expect(await cli("reproduce", id)).toMatchObject({ code: EXIT_OK });
    expect(JSON.parse(await readFile(data, "utf8"))).toMatchObject({ letter: { id } });
    await writeFile(test, "// answers written by hand\n");

    const again = await cli("reproduce", id);
    expect(again.code).toBe(EXIT_FAILURE);
    expect(again.stderr).toContain(
      `error: ${test} already exists: remove it, or name another with --output\n`,
    );
    expect(again.stderr).not.toContain("captureReproduction");
    await rm(test);
    expect((await cli("reproduce", id)).stderr).toContain(`error: ${data} already exists`);
    await expect(readFile(test)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes the test of a failure captured elsewhere, from its file", async () => {
    const project = await loadProject({ root, logger: silentLogger });
    const app = await createApp({ ...project, logger: silentLogger });
    const captured = await app.captureReproduction(idOf("greet"));
    await app.stop();
    await writeFile(join(root, "failure.json"), JSON.stringify(captured));

    const written = await cli("reproduce", "--from", "failure.json", "--output", "from.test.ts");

    expect(written).toMatchObject({ code: EXIT_OK });
    expect(written.stdout).toContain("It fails as the handler did: TypeError.\n");
    expect(JSON.parse(await readFile(join(root, "from.json"), "utf8"))).toEqual(
      captured.reproduction,
    );
    expect(await readFile(join(root, "from.test.ts"), "utf8")).toContain(
      'import { registry } from "./.bounda/registry.ts";',
    );

    const again = await cli("reproduce", "--from", "failure.json", "--output", "from.test.ts");
    expect(again).toMatchObject({ code: EXIT_FAILURE });
    expect(again.stderr).toContain("already exists");
    await writeFile(join(root, "people.txt"), "ana@example.com");
    for (const [file, reason] of [
      ["people.txt", "it is not JSON\n"],
      ["from.json", "it is not what captureReproduction answers"],
      ["nowhere.json", "ENOENT"],
    ] as const) {
      const refused = await cli("reproduce", "--from", file);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toContain(`error: could not read ${join(root, file)}: ${reason}`);
    }
    for (const args of [[], ["letter-1", "--from", "failure.json"]]) {
      const refused = await cli("reproduce", ...args);
      expect(refused.code).toBe(EXIT_CONVENTION);
      expect(refused.stderr).toContain("name the dead letter, or a file with --from, and not both");
    }
  });

  it("refuses a letter that is not there, a file that is no test, and a path it cannot write", async () => {
    const missing = await cli("reproduce", "../nope");
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(missing.stderr).toContain('error: Dead letter "../nope" not found');

    const noTest = await cli("reproduce", idOf("greet"), "--output", "tests/greet.json");
    expect(noTest.code).not.toBe(EXIT_OK);
    expect(noTest.stderr).toContain("expected the path of the test to write, ending in .ts");

    const inFile = await cli("reproduce", idOf("greet"), "--output", "tsconfig.json/greet.test.ts");
    expect(inFile.code).toBe(EXIT_FAILURE);
    expect(inFile.stderr).toContain("error: could not write the test: ");
  });
});
