import { describe, expect, it } from "vitest";
import { readExports } from "./literal-export.ts";

const exportedLiteralOf = (source: string, name: string) => readExports(source).literalOf(name);
const literal = (value: string | readonly string[]) => ({ kind: "literal", value });
const COMPUTED = { kind: "computed" };
const ABSENT = { kind: "absent" };

describe("readExports", () => {
  it("reads a string or an array of strings declared with const, in any quotes", () => {
    expect(exportedLiteralOf('export const on = "OrderPlaced";\n', "on")).toEqual(
      literal("OrderPlaced"),
    );
    expect(exportedLiteralOf("export const on = 'OrderPlaced'", "on")).toEqual(
      literal("OrderPlaced"),
    );
    expect(exportedLiteralOf("export const on = `OrderPlaced`;", "on")).toEqual(
      literal("OrderPlaced"),
    );
    expect(exportedLiteralOf("export const on = [\"OrderPlaced\", 'OrderPaid'];", "on")).toEqual(
      literal(["OrderPlaced", "OrderPaid"]),
    );
    expect(exportedLiteralOf("export const on = [];", "on")).toEqual(literal([]));
  });

  it("reads past a type annotation, as const, satisfies, a trailing comma, line breaks and comments", () => {
    const source = [
      'import type { Policy } from "./+types/settle";',
      "",
      "/* reacts to both: see https://example.com/settle */",
      "export const on: readonly string[] = [",
      '  "OrderPaid", // paid // twice',
      "  /* and */ 'OrderPlaced',",
      "] as const satisfies readonly string[]",
      "",
      "export const handler = async ({ event }: Policy.HandlerArgs) => event;",
    ].join("\n");
    expect(exportedLiteralOf(source, "on")).toEqual(literal(["OrderPaid", "OrderPlaced"]));
    expect(exportedLiteralOf('export const on = "OrderPaid"\n  as const;\n', "on")).toEqual(
      literal("OrderPaid"),
    );
    expect(exportedLiteralOf('export const on = "Order//Paid";', "on")).toEqual(
      literal("Order//Paid"),
    );
    expect(exportedLiteralOf('export const/* triggers */on = "OrderPaid";', "on")).toEqual(
      literal("OrderPaid"),
    );
    const placeholder = ["$", "{kind}"].join("");
    expect(exportedLiteralOf(`export const on = "Order${placeholder}";`, "on")).toEqual(
      literal(`Order${placeholder}`),
    );
  });

  it("reads one exported by a list, under its own name or another", () => {
    expect(exportedLiteralOf('const on = ["OrderPaid"];\nexport { on };\n', "on")).toEqual(
      literal(["OrderPaid"]),
    );
    expect(
      exportedLiteralOf('const triggers = "OrderPaid";\nexport { handler, triggers as on };', "on"),
    ).toEqual(literal("OrderPaid"));
    expect(exportedLiteralOf('const on = "OrderPaid";\nexport { type on };', "on")).toEqual(ABSENT);
    expect(
      exportedLiteralOf(
        'import { run } from "./run";\nconst trigger$=["OrderPaid"];\nexport { trigger$  as  on };',
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
  });

  it("tells a module that does not export the name from one that exports what it cannot read", () => {
    expect(exportedLiteralOf("export const handler = () => {};\n", "on")).toEqual(ABSENT);
    expect(exportedLiteralOf('export const once = "OrderPaid";\n', "on")).toEqual(ABSENT);
    expect(exportedLiteralOf('// export const on = "OrderPaid";\n', "on")).toEqual(ABSENT);
    expect(exportedLiteralOf('const on = "OrderPaid";\n', "on")).toEqual(ABSENT);
    expect(
      exportedLiteralOf("type Triggers = string[];\nexport { type Triggers as on };", "on"),
    ).toEqual(ABSENT);
    for (const source of [
      'export const other = 1;\nlet more, on = "OrderPaid";',
      'export const other = 1; let more, on = "OrderPaid";',
      'export const other = 1\nlet more, on = "OrderPaid";',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(ABSENT);
    }
    for (const source of [
      "export const handler = (event, { on }) => on(event);",
      'export const handler = ({ on = "x" }) => on, other = 1;',
      'export const trigger = { on: "OrderPaid" };\nconst on = 1;',
      'export const other = 1\nconst on = "OrderPaid";',
      "export const once = 1, onward = 2;",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(ABSENT);
    }
    for (const source of [
      'export let on = "OrderPaid";',
      'export var on = ["OrderPaid"];',
      'export function on() { return "OrderPaid"; }',
      "export const on = events;",
      'export const on = [...events, "OrderPaid"];',
      'export const on = ["OrderPaid", name];',
      'export const on = ["OrderPaid"].concat(more);',
      'export const on = "Order" + "Paid";',
      'export const on = "OrderPaid"\n  + suffix;',
      'export const on = ["OrderPaid"]\n  .filter(Boolean);',
      'export const on = ["OrderPaid"] as const\n  .filter(Boolean);',
      `export const on = \`Order\${kind}\`;`,
      'export const on = "OrderPaid", other = 1;',
      'export const other = 1, on = "OrderPaid";',
      'export const other = [1, 2],\n  on = ["OrderPaid"];',
      "export const { on } = triggers;",
      "export const [on] = triggers;",
      "export const { triggers: on } = module;",
      "export const { other = 1, on } = triggers;",
      'export const check = () => { run(); }, on = "OrderPaid";',
      'import { run } from "./run";\nexport let on = "OrderPaid";',
      'import { run } from "./run";\nexport function on() { return "OrderPaid"; }',
      'const on = ["OrderPaid"];\nexport { on } from "./triggers";',
      "export const on = 'Order\\'s';",
      'export const on = ["Order\\"Paid"];',
      'export const on = ["Order" + "Paid"];',
      "export const on = String.raw\n  `OrderPaid`;",
      "export const on = `Order\r\nPaid`;",
      "export const on = `OrderPaid",
      "export const on =",
      'export { on } from "./triggers";',
      "const triggers = make();\nexport { triggers as on };",
      "export { triggers as on };",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("reads an export wherever a statement starts at the top level", () => {
    for (const source of [
      '  export const on = ["OrderPaid"];\n',
      'export const project = () => {}; export const on = ["OrderPaid"];\n',
      'function helper() {} export const on = ["OrderPaid"];\n',
      '﻿export const on = ["OrderPaid"];\n',
      '#!/usr/bin/env node\nexport const on = ["OrderPaid"];\n',
      'export const project = () => {}\r\nexport const on = [\r\n  "OrderPaid", // paid\r\n];\r\n',
      'export default { handler };\nexport const on = ["OrderPaid"];\n',
      'export const on = ["OrderPaid"]\n"use strict";\n',
      'export const small = size < limit;\nexport const on = ["OrderPaid"];\n',
      'export const on = ["OrderPaid"];\nexport const small = size < limit',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
  });

  it("reads past strings, comments, templates and regular expressions that hold code", () => {
    const placeholder = ["$", "{"].join("");
    for (const source of [
      `const greeting = \`hi ${placeholder}{ a: "}" }.a} \\\`\${"\`"}\`;\nexport const on = "OrderPaid";\n`,
      `const nested = \`${placeholder}\`${placeholder}"}"}\`}\`;\nexport const on = "OrderPaid";\n`,
      'const pattern = /"|\\/\\/|[/`]export const on = "OrderPlaced"/g;\nexport const on = "OrderPaid";\n',
      'const ratio = 1 / 2; const half = ratio / 2;\nexport const on = "OrderPaid";\n',
      '/* export const on = "OrderPlaced"; */ export const on = "OrderPaid";\n',
      'const text = "export const on = \\"OrderPlaced\\"";\nexport const on = "OrderPaid";\n',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal("OrderPaid"));
    }
  });

  it("reads a / after a non-null assertion, a property named like a keyword or type arguments as a division", () => {
    for (const source of [
      "export const project = (part: number, total: number) => Math.round(part! / total * 100) / 100;\n",
      "export const project = (parts: number[], total: number) => Math.round(parts[0]!! / total) / 100;\n",
      "export const project = ({ row }) => (row.in / 2) / 3;\n",
      "export const project = ({ row }) => (row?.of / 2) / 3;\n",
      "export const project = ({ rules }) => (rules.if(1) / 2) / 3;\n",
      "export const project = ({ cents }) => Math.round(cents as Cents<2> / 100) / 100;\n",
    ]) {
      expect(
        exportedLiteralOf(`${source}export const on = ["OrderPaid"];\n`, "on"),
        source,
      ).toEqual(literal(["OrderPaid"]));
    }
    expect(
      exportedLiteralOf(
        'const ratio = (row.default / 2) / 3;\nexport const formerly = ["OrderCreated"];\n',
        "formerly",
      ),
    ).toEqual(literal(["OrderCreated"]));
  });

  it("reads a / after the head of if, while or for, or after a ! that starts a line, as a regular expression", () => {
    for (const source of [
      "export const project = ({ note }) => {\n  if (note) /[(]/.test(note);\n};\n",
      "export const project = ({ notes }) => {\n  while (notes.length) /[(]/.test(notes.pop());\n};\n",
      "export const project = ({ notes }) => {\n  for (const note of notes) /[(]/.test(note);\n};\n",
      "export const project = async ({ notes }) => {\n  for await (const note of notes) /[(]/.test(note);\n};\n",
      "export const project = ({ note }) => {\n  const text = note\n  !/[(]/.test(text) && log(text)\n}\n",
    ]) {
      expect(
        exportedLiteralOf(`${source}export const on = ["OrderPaid"];\n`, "on"),
        source,
      ).toEqual(literal(["OrderPaid"]));
    }
  });

  it("refuses every name of a module whose brackets it cannot pair up, or that spells a name with an escape", () => {
    for (const source of [
      "export const handler = () => {\n",
      "export const handler = () => {};\n});\n",
      "export const handler = (event) => [event);\n",
      // A `/` that starts a statement after a block reads as a division.
      "export const project = ({ note }) => {\n  if (note) {\n    log(note);\n  }\n  /[(]/.test(note);\n};\n",
      'export const \\u006fn = ["OrderPaid"];\n',
      'const on = ["OrderPaid"];\nexport { o\\u006e };\n',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
      expect(exportedLiteralOf(source, "formerly"), source).toEqual(COMPUTED);
    }
  });

  it("reads a list export under a string name, and refuses one it cannot read", () => {
    expect(
      exportedLiteralOf('const triggers = ["OrderPaid"];\nexport { triggers as "on" };\n', "on"),
    ).toEqual(literal(["OrderPaid"]));
    expect(
      exportedLiteralOf(
        'const triggers = ["OrderPaid"];\nexport { triggers as "o\\u006e" };',
        "on",
      ),
    ).toEqual(COMPUTED);
  });

  it("reads a list export's local only from a lone const declared once at the top level", () => {
    expect(
      exportedLiteralOf(
        [
          "const helper = () => {",
          '  const on = "OrderPlaced";',
          "  return on;",
          "};",
          'const on = ["OrderPaid"];',
          "export { on, helper };",
        ].join("\n"),
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
    for (const source of [
      'import { triggers as on } from "./triggers";\nexport { on };\nexport const project = () => {\n  const on = "OrderPlaced";\n  return on;\n};\n',
      'import on from "./triggers";\nexport { on };',
      'import * as on from "./triggers";\nexport { on };',
      'const on = ["OrderPaid"];\nfunction on() {}\nexport { on };',
      'var on = ["OrderPaid"];\nvar on = ["OrderPlaced"];\nexport { on };',
      'let on = ["OrderPaid"];\nexport { on };',
      'const other = 1, on = ["OrderPaid"];\nexport { on };',
      'const { on } = { on: ["OrderPaid"] };\nexport { on };',
      "declare const on: readonly string[];\nexport { on };",
      "class on {}\nexport { on };",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    expect(
      exportedLiteralOf(
        'import { on as trigger } from "./triggers";\nconst on = ["OrderPaid"];\nexport { on, trigger };',
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
  });

  it("reads only as and satisfies clauses past the literal, never an expression past them", () => {
    for (const source of [
      'export const on = "OrderPaid" as const;',
      'export const on = "OrderPaid" satisfies string;',
      'export const on: string = "OrderPaid";',
      'export const on = ["OrderPaid"] as unknown as readonly string[];',
      `export const on = ["OrderPaid"] satisfies ReadonlyArray<Event["type"] | \`Order${["$", "{string}"].join("")}\`>;`,
      'export const on = ["OrderPaid"] satisfies\n  | readonly string[]\n  | string;',
      'export const on = ["OrderPaid"] as const satisfies ReadonlyArray<Extract<Event["type"], string>>',
      'export const on = ["OrderPaid"] as Readonly<string[]> satisfies Record<number, string>;',
      'export const on = "OrderPaid" satisfies string | -1;',
      'export const on = "OrderPaid" as unknown as -1;',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(
        literal(source.includes("[") ? ["OrderPaid"] : "OrderPaid"),
      );
    }
    for (const source of [
      'export const on = "OrderPlaced" as string && "OrderPaid";',
      'export const on = "OrderPlaced" as string || "OrderPaid";',
      'export const on = "OrderPlaced" as string ?? "OrderPaid";',
      'export const on = "OrderPlaced" as string ? "OrderPaid" : "OrderPlaced";',
      'export const on = ["OrderPlaced"] as string[]\n  [0];',
      'export const on = "OrderPlaced" satisfies string\n  + "Paid";',
      'export const on = ("OrderPaid");',
      'export const on = ["OrderPaid"]!;',
      'export const on = "OrderPaid" as any - 1;',
      'export const on = "OrderPaid" as Cents<2> - 1;',
      'export const on = "OrderPaid" as string > "OrderPlaced";',
      'export const on = "OrderPaid" as any < 1;',
      'export const on = "OrderPaid" as any < 1',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("binds a declarator's binding alone, past a type annotation whatever it holds", () => {
    for (const source of [
      "export const handler: A extends B ? C : D = (on) => on;\n",
      "export const handler: Args extends { readonly on: infer E }\n  ? (on: E) => void\n  : never = (on) => on;\n",
      "export let handler!: (on: string) => void, other = 1;\n",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(ABSENT);
      expect(exportedLiteralOf(source, "formerly"), source).toEqual(ABSENT);
    }
    expect(
      exportedLiteralOf(
        'export const on: string extends string ? "OrderPaid" : never = "OrderPaid";',
        "on",
      ),
    ).toEqual(literal("OrderPaid"));
    for (const source of [
      'export const make = create<Event, Order>, on = "OrderPaid";',
      'export const make = create<Event, "OrderPaid">, on = "OrderPaid";',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("finds no export in a type, a parameter or a nested declaration that names it", () => {
    for (const source of [
      "export const handler: (args: { readonly on: string }) => void = () => {};\n",
      'export const restricted: { readonly on: string } = { on: "OrderPaid" };\n',
      "export const handler = <T,>(on: T) => on;\n",
      "export const handler = <const T extends string>(on: T) => on, other = 1;\n",
      "export const helpers: Record<string, (on: Date) => string> = {};\n",
      "export const lookup = new Map<string, (on: Date) => string>(), more = 1;\n",
      "export const lookup = new Map<string, Array<(on: Date) => string>>(), more = 1;\n",
      "export function handler(on: string) {\n  const formerly = [on];\n  return formerly;\n}\n",
      'declare module "./triggers" {\n  export const on: string[];\n}\n',
      "export type Triggers = { on: string[] };\nexport interface Handler { (on: string): void }\n",
      'export * as helpers from "./helpers";\nexport const handler = () => {};\n',
      'export type * from "./triggers";\n',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(ABSENT);
      expect(exportedLiteralOf(source, "formerly"), source).toEqual(ABSENT);
    }
  });

  it("refuses an export it cannot read as a literal however it binds the name", () => {
    for (const source of [
      'export const on = "OrderPaid", other = 1;',
      'export const { on } = { on: "OrderPaid" };',
      "export declare const on: readonly string[];",
      "export default function on() {}\nexport { on };",
      'export * as on from "./triggers";',
      'export { "on" } from "./triggers";',
      "export import on = triggers.on;",
      'export const on = ["OrderPaid"];\nexport { on as on };',
      "export let on!: string[];",
      "export declare const on: readonly string[]",
      "export function* on() {}",
      "export async function on() {}",
      "export async function* on() {}",
      "export abstract class on {}",
      "export const enum on {}",
      "export function on(event: string): void;\nexport function on(event: unknown) {}",
      "declare function on(): string[]\nexport { on };",
      "export declare function on(): string[]",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("tells what a module exports by name from what it re-exports whole", () => {
    const exports = readExports(
      [
        "export const a = 1, { b, c: [d] } = e;",
        "export function f() {}",
        "export default class {}",
        'export * as g from "./g";',
        "export { h, i as j, type k, type l as m };",
        'export { n } from "./n";',
        "export type O = string;",
        "export interface P {}",
        "export enum Q {}",
        'export * from "./r";',
      ].join("\n"),
    );
    expect([...exports.names].sort()).toEqual(
      ["a", "b", "c", "d", "default", "f", "g", "h", "j", "n", "Q"].sort(),
    );
    expect(exports.reExportsAll).toBe(true);
    expect(readExports('export type * from "./r";').reExportsAll).toBe(false);
    expect(readExports('export * as r from "./r";').reExportsAll).toBe(false);
  });
});
