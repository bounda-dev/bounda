import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import { checkStoredCommands, commandProblemOf } from "./command-lineage.ts";

const at = { kind: "command", scope: "", head: "PayOrder" } as const;

describe("commandProblemOf", () => {
  it("lists every name the store holds of different commands, the last after an and", () => {
    expect(
      commandProblemOf({
        ...at,
        conflict: "joined",
        names: ["ChargeOrder", "SettleOrder", "BillOrder"],
      }),
    ).toBe(
      'PayOrder: the store holds "ChargeOrder", "SettleOrder" and "BillOrder" as names of different commands: list in formerly only the names the command had itself',
    );
  });

  it("names a command the store holds as merged a record of a newer Bounda", () => {
    expect(
      commandProblemOf({
        ...at,
        conflict: "remerged",
        name: "SettleOrder",
        stored: "former",
        into: "PayOrder",
      }),
    ).toBe(
      'PayOrder: the store holds "SettleOrder" as merged, which only a newer Bounda records of a command: deploy the newer code: roll forward, never back',
    );
  });
});

describe("checkStoredCommands", () => {
  it("refuses with every problem on a line of its own, and nothing without one", () => {
    expect(() => checkStoredCommands({ commandProblems: [] })).not.toThrow();
    expect(() => checkStoredCommands({ commandProblems: ["first", "second"] })).toThrow(
      new ConfigurationError(
        "The store holds names of commands this code does not account for:\n- first\n- second",
      ),
    );
  });
});
