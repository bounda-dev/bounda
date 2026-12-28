import { describe, expect, it } from "vitest";
import type { LineageName, LineageRole } from "../../adapter/storage/event-store.ts";
import { type DeclaredLineage, type HeldName, resolveLineages } from "./stored-lineages.ts";

// A lineage of `order` events: its current name, then the names it lists with their roles.
const declared = (
  head: string,
  others: Readonly<Record<string, LineageRole>> = {},
  { role = "current", scope = "order" }: { role?: LineageRole; scope?: string } = {},
): DeclaredLineage => ({
  kind: "event",
  scope,
  names: [
    { name: head, role },
    ...Object.entries(others).map(([name, other]) => ({ name, role: other })),
  ],
});

const row = (
  name: string,
  identity: string,
  role: LineageRole,
  { kind = "event", scope = "order" }: { kind?: string; scope?: string } = {},
): LineageName => ({ kind, scope, name, identity, role });

const resolve = (
  lineages: readonly DeclaredLineage[],
  stored: readonly LineageName[] = [],
  held: readonly HeldName[] = [],
) => resolveLineages({ declared: lineages, stored, held });

// Names of `order` events the store keeps data under.
const holding = (...names: readonly string[]): readonly HeldName[] =>
  names.map((name) => ({ kind: "event", scope: "order", name }));

describe("resolveLineages", () => {
  it("gives a lineage the store holds nothing of its oldest former name, or its own, and records every name it declares", () => {
    const resolved = resolve([
      declared("C", { A: "former", B: "former", M: "merged" }),
      declared("D"),
      declared("R", { Q: "former" }, { role: "retired" }),
    ]);
    expect(resolved.identities).toEqual(["A", "D", "Q"]);
    expect(resolved.conflicts).toEqual([]);
    expect(resolved.changes).toEqual([
      row("A", "A", "former"),
      row("B", "A", "former"),
      row("C", "A", "current"),
      row("D", "D", "current"),
      row("M", "A", "merged"),
      row("Q", "Q", "former"),
      row("R", "Q", "retired"),
    ]);
  });

  it("gives a lineage the store recorded none of its own names of the one of them it keeps data under, before its oldest former name", () => {
    const renamed = declared("C", { A: "former", B: "former", M: "merged" });
    const held = resolve([renamed], [], holding("B"));
    expect(held.identities).toEqual(["B"]);
    expect(held.conflicts).toEqual([]);
    expect(held.changes).toEqual([
      row("A", "B", "former"),
      row("B", "B", "former"),
      row("C", "B", "current"),
      row("M", "B", "merged"),
    ]);
    expect(resolve([renamed], [], holding("C")).identities).toEqual(["C"]);
    // Neither a name it merges in, nor one of another kind or scope, nor one it does not declare.
    expect(
      resolve(
        [renamed],
        [],
        [
          ...holding("M", "X"),
          { kind: "process", scope: "order", name: "B" },
          { kind: "event", scope: "invoice", name: "B" },
        ],
      ).identities,
    ).toEqual(["A"]);
    // Once the store recorded one of its names, the identity it recorded.
    expect(resolve([renamed], [row("A", "A", "former")], holding("B")).identities).toEqual(["A"]);
  });

  it("tells a lineage the store recorded none of its own names of that it keeps data under two of them", () => {
    const renamed = declared("C", { A: "former", B: "former" });
    const forked = resolve([renamed], [], holding("C", "A"));
    expect(forked.forked).toEqual([
      { kind: "event", scope: "order", head: "C", names: ["A", "C"] },
    ]);
    expect(forked.conflicts).toEqual([]);
    // Neither of the two is taken over the other: the identity stays its oldest former name.
    expect(forked.identities).toEqual(["A"]);
    expect(resolve([renamed], [], holding("C")).forked).toEqual([]);
    expect(resolve([renamed], [row("B", "B", "former")], holding("C", "A")).forked).toEqual([]);
  });

  it("records the names in the code-point order of their kind, scope and name", () => {
    const process: DeclaredLineage = {
      kind: "process",
      scope: "a",
      names: [{ name: "P", role: "current" }],
    };
    expect(resolve([process, declared("Z")]).changes).toEqual([
      row("Z", "Z", "current"),
      row("P", "P", "current", { kind: "process", scope: "a" }),
    ]);
  });

  it("keeps the identity the store recorded across a rename back and a reorder, recording only the roles that changed", () => {
    // A, renamed B, renamed back A.
    const back = resolve(
      [declared("A", { B: "former" })],
      [row("A", "A", "former"), row("B", "A", "current")],
    );
    expect(back.identities).toEqual(["A"]);
    expect(back.conflicts).toEqual([]);
    expect(back.changes).toEqual([row("A", "A", "current"), row("B", "A", "former")]);
    const reordered = resolve(
      [declared("C", { B: "former", A: "former" })],
      [row("A", "A", "former"), row("B", "A", "former"), row("C", "A", "current")],
    );
    expect(reordered).toEqual({
      identities: ["A"],
      conflicts: [],
      forked: [],
      changes: [],
    });
  });

  it("records nothing when the store holds the lineages as declared, nor reads names of another kind or scope", () => {
    const stored = [
      row("A", "A", "current"),
      row("B", "B", "current", { kind: "process" }),
      row("B", "B", "current", { scope: "invoice" }),
      row("C", "C", "current", { scope: "invoice" }),
    ];
    expect(resolve([declared("A")], stored)).toEqual({
      identities: ["A"],
      conflicts: [],
      forked: [],
      changes: [],
    });
    expect(resolve([declared("B"), declared("C", { A: "former" })], stored)).toEqual({
      identities: ["B", "A"],
      conflicts: [],
      forked: [],
      changes: [row("A", "A", "former"), row("B", "B", "current"), row("C", "A", "current")],
    });
  });

  it("keeps the lineages of commands, one scope across the app, apart from those of events of the same names", () => {
    const command = (head: string, formerly: readonly string[] = []): DeclaredLineage => ({
      kind: "command",
      scope: "",
      names: [
        { name: head, role: "current" },
        ...formerly.map((name) => ({ name, role: "former" as const })),
      ],
    });
    const asCommand = { kind: "command", scope: "" };
    // The event `PayOrder`, and the command `PayOrder`, renamed `SettleOrder`.
    const stored = [
      row("PayOrder", "PayOrder", "current"),
      row("PayOrder", "PayOrder", "former", asCommand),
      row("SettleOrder", "PayOrder", "current", asCommand),
    ];
    expect(resolve([declared("PayOrder"), command("SettleOrder", ["PayOrder"])], stored)).toEqual({
      identities: ["PayOrder", "PayOrder"],
      conflicts: [],
      forked: [],
      changes: [],
    });
    expect(
      resolve([declared("PayOrder"), command("SettleOrder"), command("PayOrder")], stored)
        .conflicts,
    ).toEqual([
      {
        kind: "command",
        scope: "",
        head: "SettleOrder",
        conflict: "split",
        heads: ["PayOrder", "SettleOrder"],
        names: ["PayOrder", "SettleOrder"],
      },
    ]);
  });

  it("refuses two lineages that hold names of one the store recorded, as when a former name is taken out of formerly and declared anew", () => {
    const stored = [row("X", "X", "former"), row("Y", "X", "current")];
    const resolved = resolve([declared("Y"), declared("X")], stored);
    expect(resolved.conflicts).toEqual([
      {
        kind: "event",
        scope: "order",
        head: "Y",
        conflict: "split",
        heads: ["X", "Y"],
        names: ["X", "Y"],
      },
    ]);
    // A merged name counts as much as any other.
    expect(
      resolve(
        [declared("B", { A: "merged" }), declared("A2")],
        [row("A", "A", "current"), row("A2", "A", "former"), row("B", "B", "current")],
      ).conflicts,
    ).toEqual([
      {
        kind: "event",
        scope: "order",
        head: "B",
        conflict: "split",
        heads: ["A2", "B"],
        names: ["A", "A2"],
      },
    ]);
  });

  it("refuses names a lineage does not merge in that the store recorded as two lineages", () => {
    const resolved = resolve(
      [declared("B", { A: "former" })],
      [row("A", "A", "current"), row("B", "B", "current")],
    );
    expect(resolved.conflicts).toEqual([
      { kind: "event", scope: "order", head: "B", conflict: "joined", names: ["A", "B"] },
    ]);
    expect(
      resolve(
        [declared("B", { A: "merged" })],
        [row("A", "A", "current"), row("B", "B", "current")],
      ).conflicts,
    ).toEqual([]);
    // With no identity its own, nor is one it merges in told apart from its own names.
    expect(
      resolve(
        [declared("C", { A: "former", B: "former", M: "merged" })],
        [row("A", "A", "current"), row("B", "B", "current"), row("M", "A", "former")],
      ).conflicts,
    ).toEqual([
      { kind: "event", scope: "order", head: "C", conflict: "joined", names: ["A", "B"] },
    ]);
  });

  it("refuses a lineage that leaves out the current or retired name of one it touches, which no lineage declares", () => {
    // Y renamed from X, which comes back with Y deleted, or Y renamed back to X without listing Y.
    const renamed = [row("X", "X", "former"), row("Y", "X", "current")];
    const headless = {
      kind: "event",
      scope: "order",
      head: "X",
      conflict: "headless",
      names: ["X"],
      missing: ["Y"],
      absorbed: false,
    };
    expect(resolve([declared("X")], renamed).conflicts).toEqual([headless]);
    expect(resolve([declared("X", { Z: "former" })], renamed).conflicts).toEqual([headless]);
    expect(resolve([declared("X", { Y: "former" })], renamed).conflicts).toEqual([]);
    // Retired as Y, the same.
    expect(
      resolve([declared("X")], [row("X", "X", "former"), row("Y", "X", "retired")]).conflicts,
    ).toEqual([headless]);
    // A merge takes in a whole lineage, its current name too.
    expect(
      resolve([declared("C", { A: "merged" })], [row("A", "B", "former"), row("B", "B", "current")])
        .conflicts,
    ).toEqual([
      {
        kind: "event",
        scope: "order",
        head: "C",
        conflict: "headless",
        names: ["A"],
        missing: ["B"],
        absorbed: true,
      },
    ]);
    // Of the names it holds, those of that one alone.
    expect(
      resolve(
        [declared("C", { A: "merged" })],
        [row("A", "B", "former"), row("B", "B", "current"), row("C", "C", "current")],
      ).conflicts,
    ).toEqual([
      {
        kind: "event",
        scope: "order",
        head: "C",
        conflict: "headless",
        names: ["A"],
        missing: ["B"],
        absorbed: true,
      },
    ]);
    // Renamed back with a name merged in, the merge takes nothing in whole.
    expect(
      resolve(
        [declared("X", { M: "merged" })],
        [row("X", "X", "former"), row("M", "X", "merged"), row("Y", "X", "current")],
      ).conflicts,
    ).toEqual([{ ...headless, names: ["M", "X"] }]);
  });

  it("refuses a name the store recorded as retired that comes back as a current name, but not as another's former one", () => {
    const stored = [row("X", "X", "retired")];
    expect(resolve([declared("X")], stored).conflicts).toEqual([
      { kind: "event", scope: "order", head: "X", conflict: "unretired", name: "X" },
    ]);
    expect(resolve([declared("X", {}, { role: "retired" })], stored).conflicts).toEqual([]);
    const unretired = resolve([declared("Z", { X: "former" })], stored);
    expect(unretired.conflicts).toEqual([]);
    expect(unretired.identities).toEqual(["X"]);
    expect(unretired.changes).toEqual([row("X", "X", "former"), row("Z", "X", "current")]);
  });

  it("refuses, within the lineage's own identity, a merged name that is no longer merged, and one that was not and is now", () => {
    const merged = [row("A", "B", "merged"), row("B", "B", "current")];
    const remerged = (head: string, name: string, stored: LineageRole) => ({
      kind: "event",
      scope: "order",
      head,
      conflict: "remerged",
      name,
      stored,
      into: "B",
    });
    expect(resolve([declared("B", { A: "former" })], merged).conflicts).toEqual([
      remerged("B", "A", "merged"),
    ]);
    expect(resolve([declared("A", { B: "former" })], merged).conflicts).toEqual([
      remerged("A", "A", "merged"),
    ]);
    expect(resolve([declared("A", { B: "merged" })], merged).conflicts).toEqual([
      remerged("A", "A", "merged"),
      remerged("A", "B", "current"),
    ]);
    const renamed = [row("A", "B", "former"), row("B", "B", "current")];
    expect(resolve([declared("B", { A: "merged" })], renamed).conflicts).toEqual([
      remerged("B", "A", "former"),
    ]);
    // Into the name the store holds the event under, whatever its identity.
    expect(
      resolve(
        [declared("B", { A: "former", M: "former" })],
        [row("A", "A", "former"), row("B", "A", "current"), row("M", "A", "merged")],
      ).conflicts,
    ).toEqual([remerged("B", "M", "merged")]);
  });

  it("keeps a name of the lineage's own identity it no longer declares as recorded", () => {
    const stored = [row("A", "A", "former"), row("B", "A", "current"), row("Gone", "A", "former")];
    const resolved = resolve([declared("B", { A: "former" })], stored);
    expect(resolved.conflicts).toEqual([]);
    expect(resolved.changes).toEqual([]);
  });

  it("moves to the identity of a lineage every name of one it merges in whole, those it no longer declares too", () => {
    const stored = [
      row("A0", "A0", "former"),
      row("A", "A0", "current"),
      row("Gone", "A0", "former"),
      row("B", "B", "current"),
    ];
    const resolved = resolve([declared("B", { A: "merged", A0: "merged" })], stored);
    expect(resolved.identities).toEqual(["B"]);
    expect(resolved.conflicts).toEqual([]);
    expect(resolved.changes).toEqual([
      row("A", "B", "merged"),
      row("A0", "B", "merged"),
      row("Gone", "B", "merged"),
    ]);
    // Into a new event, merging both, it keeps the identity of neither.
    const fresh = resolve([declared("C", { A: "merged", A0: "merged", B: "merged" })], stored);
    expect(fresh.identities).toEqual(["C"]);
    expect(fresh.conflicts).toEqual([]);
    expect(fresh.changes).toEqual([
      row("A", "C", "merged"),
      row("A0", "C", "merged"),
      row("B", "C", "merged"),
      row("C", "C", "current"),
      row("Gone", "C", "merged"),
    ]);
    // What that one had merged in moves with it.
    expect(
      resolve(
        [declared("B", { A: "merged" })],
        [row("A", "A", "current"), row("X", "A", "merged"), row("B", "B", "current")],
      ).changes,
    ).toEqual([row("A", "B", "merged"), row("X", "B", "merged")]);
  });
});
