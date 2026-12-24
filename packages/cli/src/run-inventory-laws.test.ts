import { resolve } from "node:path";
import type { PersonalDataInventory, PersonalDataInventoryArgs } from "@bounda-dev/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { secondPrinter, underTwo } from "./fixtures/two-laws.ts";
import { formatInventory, formatInventoryMarkdown } from "./inventory-output.ts";
import { gdprPrinter, type LawPrinters } from "./law-output.ts";
import { EXIT_CONVENTION, EXIT_OK, runCli } from "./run.ts";

// No project this package loads can be under a law Bounda does not admit. So the record of an app
// under two laws, which gives its values per law, stands here for the one core draws, as core
// draws it: for the laws it is handed, in the order the app declares them; and the second law has
// a printer.
const core = vi.hoisted(() => ({
  drawn: [] as PersonalDataInventoryArgs[],
  findings: undefined as PersonalDataInventory["findings"] | undefined,
}));

vi.mock("@bounda-dev/core", async (original) => ({
  ...(await original<typeof import("@bounda-dev/core")>()),
  personalDataInventory: (args: PersonalDataInventoryArgs) => {
    core.drawn.push(args);
    return recordFor(args.laws);
  },
}));

vi.mock("./law-output.ts", async (original) => {
  const actual = await original<typeof import("./law-output.ts")>();
  const { secondPrinter: second } = await import("./fixtures/two-laws.ts");
  return { ...actual, LAW_PRINTERS: { gdpr: actual.gdprPrinter, second } };
});

const DECLARED: readonly string[] = ["gdpr", "second"];

const partOf = (value: unknown, laws: readonly string[]): unknown => {
  if (Array.isArray(value)) return value.map((held) => partOf(held, laws));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, held]) => [
      key,
      key === "laws" ? Object.fromEntries(laws.map((law) => [law, held[law]])) : partOf(held, laws),
    ]),
  );
};

const recordFor = (asked: readonly string[] = DECLARED): PersonalDataInventory => {
  const laws = DECLARED.filter((law) => asked.includes(law));
  const record = partOf(underTwo, laws) as PersonalDataInventory;
  return {
    ...record,
    findings: (core.findings ?? record.findings).flatMap((finding) => {
      const askedBy = finding.askedBy.filter((law) => laws.includes(law));
      return askedBy.length === 0 ? [] : [{ ...finding, askedBy }];
    }),
  };
};

const printers = { gdpr: gdprPrinter, second: secondPrinter } as unknown as LawPrinters;

const fixture = resolve(import.meta.dirname, "fixtures/inventory-project");

const cli = async (...argv: readonly string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli({
    argv: ["personal-data", "inventory", ...argv],
    cwd: fixture,
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => err.push(text) },
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
};

const asked = (): readonly unknown[] => core.drawn.map(({ laws }) => laws);

const only = (law: "gdpr" | "second", message: string): PersonalDataInventory["findings"] =>
  [{ kind: "no-basis", holder: null, field: null, message, askedBy: [law] }] as never;

beforeEach(() => {
  core.drawn.length = 0;
  core.findings = undefined;
});

describe("bounda personal-data inventory of an app under two laws", () => {
  it("prints one record per law, and names none to the record it draws", async () => {
    const { code, stdout, stderr } = await cli();
    expect(stderr).toBe("");
    expect(stdout).toBe(`${formatInventory(underTwo, printers)}\n`);
    expect(code).toBe(EXIT_CONVENTION);
    expect(core.drawn).toHaveLength(1);
    expect(core.drawn[0]).not.toHaveProperty("laws");
    expect((await cli("--markdown")).stdout).toBe(
      `${formatInventoryMarkdown(underTwo, printers)}\n`,
    );
  });

  it("takes --law once for each law, and hands them on as given", async () => {
    const { stdout } = await cli("--law", "second", "--law", "gdpr");
    expect(asked()).toEqual([["second", "gdpr"]]);
    // In the order the app declares them, as the record tells them.
    expect(stdout).toBe(`${formatInventory(underTwo, printers)}\n`);
  });

  it("prints the record of the one law asked, with what that law says of each value given per law", async () => {
    const second = await cli("--law", "second");
    expect(asked()).toEqual([["second"]]);
    expect(second.stdout).toBe(`${formatInventory(recordFor(["second"]), printers)}\n`);
    expect(second.stdout).toMatch(/^Personal data inventory \(Second act section 5\)\n/);
    expect(second.stdout).toContain("  care  no ground  kept until forgotten  1 field");
    expect(second.stdout).toContain("  triage  on the ground contract, from care, history");
    expect(second.stdout).toContain(
      "  patient.lab.lab-co  Lab Co, a third-party in FR, sent abroad under standard-contractual-clauses: care",
    );
    expect(second.stdout).toContain("    kept in: event store (postgresql, in us)\n");
    expect(second.stdout).not.toContain("GDPR");
    expect(second.stdout).not.toContain("article");

    const gdpr = await cli("--law", "gdpr");
    expect(gdpr.stdout).toMatch(/^Personal data inventory \(GDPR article 30\)\n/);
    expect(gdpr.stdout).toContain("  care  contract  kept until forgotten  1 field");
    expect(gdpr.stdout).toContain("  triage  on explicit-consent, from care, history");
    expect(gdpr.stdout).toContain("  patient.lab.lab-co  Lab Co, processor in FR: care");
    expect(gdpr.stdout).toContain(
      "    kept in: event store (postgresql, in us, transferred to US under standard-contractual-clauses (article 46(2)(c)))",
    );
    expect(gdpr.stdout).not.toContain("Second act");

    const document = await cli("--law", "second", "--markdown");
    expect(document.stdout).toMatch(/^# Register of processing\n/);
    const json = await cli("--law", "second", "--json");
    expect(JSON.parse(json.stdout)).toEqual(recordFor(["second"]));
  });

  it("exits 1 while any law it prints has a finding, whichever law asks it", async () => {
    core.findings = only("second", "care has no ground");
    expect((await cli()).code).toBe(EXIT_CONVENTION);
    expect((await cli("--law", "second")).code).toBe(EXIT_CONVENTION);
    const gdpr = await cli("--law", "gdpr");
    expect(gdpr.code).toBe(EXIT_OK);
    expect(gdpr.stdout).toMatch(/\nComplete: every field is classified\n$/);

    core.findings = only("gdpr", "care has no basis");
    expect((await cli()).code).toBe(EXIT_CONVENTION);
    const second = await cli("--law", "second");
    expect(second.code).toBe(EXIT_OK);
    expect(second.stdout).toMatch(/\nNo finding\n$/);
  });
});
