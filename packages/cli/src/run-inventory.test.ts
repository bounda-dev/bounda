import { resolve } from "node:path";
import type { PersonalDataInventory } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { EXIT_CONVENTION, EXIT_FAILURE, EXIT_OK, runCli } from "./run.ts";

const fixture = resolve(import.meta.dirname, "fixtures/inventory-project");

const cli = async (argv: readonly string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli({
    argv,
    cwd: fixture,
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => err.push(text) },
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
};

describe("bounda personal-data inventory", () => {
  it("prints the record and exits 0 when every field is classified", async () => {
    const { code, stdout } = await cli(["personal-data", "inventory"]);
    expect(code).toBe(EXIT_OK);
    expect(stdout).toContain("Personal data inventory (GDPR article 30)");
    expect(stdout).toContain("  contact  consent  forgotten 730d after last activity  2 fields");
    expect(stdout).toContain("  event customer.CustomerRegistered, of the aggregate's id");
    expect(stdout).toContain("    email  contact  sealed under the person's key");
    expect(stdout).toContain("  read model customers, of the person in customerId");
    expect(stdout).toContain("  event customer.CustomerRegistered: plan");
    expect(stdout).toContain("Not marked\n  event customer.CustomerRegistered: seats\n");
    expect(stdout).toContain("Complete: every field is classified");
  });

  it("prints it as JSON", async () => {
    const { code, stdout } = await cli(["personal-data", "inventory", "--json"]);
    expect(code).toBe(EXIT_OK);
    const inventory = JSON.parse(stdout) as PersonalDataInventory;
    expect(inventory.version).toBe(4);
    expect(inventory.holders.map(({ name }) => name)).toEqual([
      "customer.CustomerRegistered",
      "customers",
    ]);
    expect(inventory.unmarked).toEqual([
      { kind: "event", name: "customer.CustomerRegistered", field: "seats" },
    ]);
    const held = (name: string) =>
      inventory.records.find((record) => record.name === name)?.withheld;
    const text = [
      { field: "errorMessage", reason: "rights-of-others" },
      { field: "errorStack", reason: "rights-of-others" },
    ];
    expect(held("dead-letters")).toEqual(text);
    expect(held("subscriber-failures")).toEqual(text);
    expect(held("remembered-answers")).toEqual([
      { field: "idempotencyKey", reason: "rights-of-others" },
      { field: "outcome", reason: "rights-of-others" },
    ]);
    expect(held("persons")).toEqual([]);
    expect(inventory.findings).toEqual([]);
  });

  it("says a retired category is retired, as JSON and as text", async () => {
    const retired = [".bounda/retired-registry.ts"];
    const json = await cli(["personal-data", "inventory", "--json", "--registry", ...retired]);
    expect(json.code).toBe(EXIT_OK);
    const inventory = JSON.parse(json.stdout) as PersonalDataInventory;
    expect(
      inventory.categories.map(({ name, retired: isRetired }) => ({ name, retired: isRetired })),
    ).toEqual(
      expect.arrayContaining([
        { name: "contact", retired: false },
        { name: "loyalty", retired: true },
      ]),
    );
    const text = await cli(["personal-data", "inventory", "--registry", ...retired]);
    expect(text.code).toBe(EXIT_OK);
    expect(text.stdout).toContain(
      "  loyalty (retired)  contract  forgotten 2y after last activity  0 fields",
    );
  });

  it("prints it as a Markdown document", async () => {
    const { code, stdout } = await cli(["personal-data", "inventory", "--markdown"]);
    expect(code).toBe(EXIT_OK);
    expect(stdout).toMatch(/^# Record of processing activities\n/);
    expect(stdout).toContain(
      "| event `customer.CustomerRegistered` | `email` | contact | the aggregate's id | sealed under the person's key | event store (memory, in eu) |",
    );
    expect(stdout).toContain("None: every field is classified.");
  });

  it("exits 1 while a store of personal data declares no location", async () => {
    const { code, stdout } = await cli([
      "personal-data",
      "inventory",
      "--config",
      "bounda.unplaced.config.ts",
    ]);
    expect(code).toBe(EXIT_CONVENTION);
    expect(stdout).toContain(
      "  storage declares no location, so the record cannot say where it is kept, nor whether keeping it there is a transfer out of the European Economic Area (article 30(1)(e)); declare one through the options of its memory()",
    );
  });

  it("exits 1 while a field is not classified or looks personal unmarked", async () => {
    const { code, stdout } = await cli([
      "personal-data",
      "inventory",
      "--registry",
      ".bounda/unclassified-registry.ts",
    ]);
    expect(code).toBe(EXIT_CONVENTION);
    expect(stdout).toContain(
      'customer.CustomerNoted: field "phone" is named like personal data ("phone") and is not marked; mark it personal or notPersonal',
    );
    expect(stdout).toContain('customer.CustomerNoted: field "age"');
    expect(stdout).toMatch(/\n2 findings\n$/);
  });

  it("says what it does in its help", async () => {
    const { stdout } = await cli(["personal-data", "--help"]);
    expect(stdout).toContain("describe the personal data the app processes");
    expect(stdout.replace(/\s+/g, " ")).toContain(
      "print the record of processing activities each law the app is under asks for, as the modules and the configuration describe them, and exit 1 while a field is not classified or looks personal unmarked",
    );
    const inventory = await cli(["personal-data", "inventory", "--help"]);
    expect(inventory.stdout).toContain("--json");
    expect(inventory.stdout).toContain("print it as JSON");
    expect(inventory.stdout).toContain("print it as a Markdown document");
  });

  it("prints the record for one of the laws the app declares", async () => {
    for (const format of [[], ["--json"], ["--markdown"]]) {
      const whole = await cli(["personal-data", "inventory", ...format]);
      // The GDPR is the one law the app is under: its record is the whole one.
      expect(await cli(["personal-data", "inventory", "--law", "gdpr", ...format])).toEqual(whole);
    }
    const { stdout } = await cli(["personal-data", "inventory", "--law", "gdpr", "--json"]);
    expect(Object.keys((JSON.parse(stdout) as PersonalDataInventory).laws)).toEqual(["gdpr"]);
    const { stdout: help } = await cli(["personal-data", "inventory", "--help"]);
    expect(help).toContain("--law <law>");
    expect(help).not.toContain("default: []");
    expect(help.replace(/\s+/g, " ")).toContain(
      "a law to print the record of, among those the tenant is under, or the app is when no tenant is named: once for each, instead of every one",
    );
  });

  it.each([
    ["a law the app is not under", ["pipeda"]],
    ["one beside a law it is under", ["gdpr", "pipeda"]],
    ["a law twice", ["gdpr", "gdpr"]],
  ])("exits 2 for %s, naming those it is under, and prints no record", async (_, laws) => {
    const given = laws.flatMap((law) => ["--law", law]);
    for (const format of [[], ["--json"], ["--markdown"]]) {
      expect(await cli(["personal-data", "inventory", ...given, ...format])).toEqual({
        code: EXIT_FAILURE,
        stdout: "",
        stderr: 'error: --law takes one or more of "gdpr", the laws the app is under, each once\n',
      });
    }
  });

  it("refuses --json with --markdown, as any misuse", async () => {
    const { code, stderr } = await cli(["personal-data", "inventory", "--json", "--markdown"]);
    expect(code).toBe(EXIT_CONVENTION);
    expect(stderr).toContain("cannot be used with option '--markdown'");
  });

  it("exits 2 when the project does not load", async () => {
    const { code, stderr } = await cli([
      "personal-data",
      "inventory",
      "--registry",
      ".bounda/missing.ts",
    ]);
    expect(code).toBe(EXIT_FAILURE);
    expect(stderr).toContain("error: Cannot find");
  });
});
