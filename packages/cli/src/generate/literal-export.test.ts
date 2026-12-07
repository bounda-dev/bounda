import { describe, expect, it } from "vitest";
import { readExports } from "./literal-export.ts";

const exportedLiteralOf = (source: string, name: string) => readExports(source).literalOf(name);
const literal = (value: string | readonly string[]) => ({ kind: "literal", value });
const COMPUTED = { kind: "computed" };
const ABSENT = { kind: "absent" };

// Reading a module four times as long takes about four times as long when the reader is linear,
// and sixteen times when it is quadratic. A ratio, unlike a budget in milliseconds, holds on a slow
// machine and under instrumentation; each time is the best of a few runs.
const LINEAR_GROWTH = 8;

const readTime = (source: string): number => {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run += 1) {
    const start = performance.now();
    exportedLiteralOf(source, "on");
    best = Math.min(best, performance.now() - start);
  }
  return best;
};

const growth = (moduleOf: (size: number) => string): number =>
  readTime(moduleOf(4_000)) / readTime(moduleOf(1_000));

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
      "export {\n  handler,\n  project,\n};",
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
      'export const small = size < limit;\nexport const on = ["OrderPaid"];\nexport const big = size > (limit);\n',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
  });

  it("reads a < that does not close before its statement ends as a comparison, without semicolons too", () => {
    for (const [comparison, closing] of [
      ["const small = total < 100", "const big = total > (100)"],
      [
        "const isSmall = (n: number): boolean => n < 10",
        "export const isBig = (n: number): boolean => n > 100",
      ],
      ["const sign = paid ? (1) : total < 0", "const over = total > limit"],
    ]) {
      const source = `${comparison}\nexport const on = ["OrderPaid"]\n${closing}\nexport const project = () => {}\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
      const upcast = source.replace("on =", "formerly =");
      expect(exportedLiteralOf(upcast, "formerly"), upcast).toEqual(literal(["OrderPaid"]));
    }
    const listed = [
      'const triggers = ["OrderPaid"]',
      "const small = total < 100",
      "export { triggers as on }",
      'total > (100) && log("big")',
    ].join("\n");
    expect(exportedLiteralOf(listed, "on")).toEqual(literal(["OrderPaid"]));
    for (const source of [
      'export const small = total < 10, on = ["OrderPaid"], big = total > (100);',
      'export const small = (n: number): boolean => n < 10, on = ["OrderPaid"], big = (n: number): boolean => n > 1;',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    expect([
      ...readExports("export const pick = <A = string, B = A>(a: A, b: B): B => b;\n").names,
    ]).toEqual(["pick"]);
  });

  it("reads a module without semicolons in time linear in its length", () => {
    const moduleOf = (size: number) =>
      `${Array.from(
        { length: size },
        (_, index) =>
          `const small${index} = total < ${index}\nconst isSmall${index} = (n: number): boolean => n < ${index}\n`,
      ).join("")}export const on = ["OrderPaid"]\n`;
    expect(exportedLiteralOf(moduleOf(1_000), "on")).toEqual(literal(["OrderPaid"]));
    expect(growth(moduleOf)).toBeLessThan(LINEAR_GROWTH);
  });

  it("reads a literal its module reads many times in time linear in its length", () => {
    const moduleOf = (size: number) =>
      `export const on = ["OrderPaid"]\n${Array.from(
        { length: size },
        (_, index) =>
          `export const has${index} = (type) => {\n  if (on.includes(type) && on[0] === type) return [...on].length\n}\n`,
      ).join("")}`;
    expect(exportedLiteralOf(moduleOf(1_000), "on")).toEqual(literal(["OrderPaid"]));
    expect(growth(moduleOf)).toBeLessThan(LINEAR_GROWTH);
  });

  it("ends a statement at a line break only where the next line cannot go on with it", () => {
    expect(
      exportedLiteralOf(
        'export const on = ["OrderPaid"] satisfies Triggers\n\nfunction helper() {}\n',
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
    // A template that starts a line is tagged by the expression before it.
    expect(exportedLiteralOf('export const on = "OrderPaid"\n`OrderPlaced`\n', "on")).toEqual(
      COMPUTED,
    );
  });

  it("ends a type clause at a line break, however its type ends, where the next line cannot go on with it", () => {
    for (const clause of [
      "as const",
      "satisfies readonly string[]",
      "as readonly string[]",
      "satisfies ReadonlyArray<string>",
    ]) {
      for (const following of [
        "function helper() {}",
        "run()",
        "type Trigger = 1",
        "class Trigger {}",
        "// a note\nfunction helper() {}",
        "/* a note */ run()",
      ]) {
        const source = `export const on = ["OrderPaid"] ${clause}\n${following}\n`;
        expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
        const listed = `const on = ["OrderPaid"] ${clause}\n${following}\nexport { on };\n`;
        expect(exportedLiteralOf(listed, "on"), listed).toEqual(literal(["OrderPaid"]));
      }
      for (const following of ["  .filter(Boolean)", "  + suffix", "  [0]", "  (other)"]) {
        const source = `export const on = ["OrderPaid"] ${clause}\n${following}\n`;
        expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
      }
    }
    for (const source of [
      'export const on = "OrderPaid" as any\n  - 1;',
      // A `<` that never closes compares, so the clause holds no type to end.
      'export const on = "OrderPaid" as\n  any < 1;',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("ends a statement at a line break after a type, however it ends, and after as const or a non-null assertion", () => {
    for (const type of [
      "void",
      "Promise<void>",
      "Array<string>",
      "never",
      "unknown",
      "undefined",
      "null",
      "this",
      "any",
      "string",
      "string | void",
    ]) {
      for (const body of [
        `type Notify = (event: string) => ${type}\non.push("OrderPaid")`,
        `type Make = new () => ${type}\non.push("OrderPaid")`,
        `let notify: (on: string[]) => ${type}\non.push("OrderPaid")`,
        `declare function take(on: string[]): ${type}\nexport function run() {\n  on.push("OrderPaid")\n}`,
        `export function take(on: string[]): ${type}\nexport function run() {\n  on.push("OrderPaid")\n}`,
        `export class Handler {\n  take(on: string[]): ${type}\n  run() {\n    on.push("OrderPaid")\n  }\n}`,
      ]) {
        const source = `export const on = ["OrderPlaced"]\n${body}\n`;
        expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
      }
    }
    for (const body of [
      "export const pick = (on) => on as const",
      "export const pick = (on) => on as void",
      "export const pick = (on) => on satisfies void",
      "export const pick = (on) => on!",
      "export const pick = (on) => on!!",
    ]) {
      const source = `export const on = ["OrderPlaced"]\n${body}\non.push("OrderPaid")\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    // After a return type a body may start on the next line.
    for (const type of ["void", "Promise<void>", "string"]) {
      const source = `export const on = ["OrderPlaced"]\nexport function take(on: string[]): ${type}\n{\n  on.push("OrderPaid")\n}\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPlaced"]));
    }
    // A `void` or a `!` that starts an expression goes on with the next line, where a function is
    // an expression that binds its name inside itself alone.
    for (const body of [
      'export const handler = () => {\n  void\n  function on() {}\n  on.push("OrderPaid")\n}',
      'export const handler = () => {\n  const ignored = void\n  function on() {}\n  on.push("OrderPaid")\n}',
      'export const handler = () => {\n  const negated = !\n  function on() {}\n  on.push("OrderPaid")\n}',
    ]) {
      const source = `export const on = ["OrderPlaced"]\n${body}\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    // At the top level such a function declares nothing, at the start of the module too.
    for (const source of [
      'const on = ["OrderPaid"]\nvoid function on() {}\nexport { on }\n',
      'const on = ["OrderPaid"]\n!\nfunction on() {}\nexport { on }\n',
      '!\nfunction helper() {}\nexport const on = ["OrderPaid"]\n',
      'void\nmain()\nexport const on = ["OrderPaid"]\n',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
  });

  it("reads a void that may be the operator, after a conditional's :, a case, |, & or =>, as going on with the next line", () => {
    for (const [after, close] of [
      ["const picked = paid ? 1 : void", ""],
      ["const picked = paid ? 1 : void!", ""],
      ["const mask = flags | void", ""],
      ["const mask = flags & void", ""],
      ["const make = () => void", ""],
      ["switch (kind) {\n    case 1: void", "\n  }"],
    ]) {
      for (const declaration of ["function on() {}", "async function on() {}", "class on {}"]) {
        const source = `export const on = ["OrderPlaced"]\nexport const handler = (kind) => {\n  ${after}\n  ${declaration}\n  on.push("OrderPaid")${close}\n}\n`;
        expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
      }
    }
    for (const after of ["b ? 1 : void", "() => void", "flags | void"]) {
      const source = `export const on = ["OrderPlaced"]\nexport const pick = (a, b, flags, take) => a ? ${after}\ntake(on): number => on.push("OrderPaid")\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    for (const after of ["paid ? 1 : void", "flags | void", "() => void"]) {
      const source = `export const picked = ${after}\nrun, on = ["OrderPaid"]\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    // A `void` after `as` or `satisfies` is a type, which ends there.
    for (const clause of ["as", "satisfies"]) {
      const source = `export const on = ["OrderPaid"]\nexport const handler = (event) => {\n  const ignored = event ${clause} void\n  function on() {}\n  return on\n}\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
  });

  it("reads a declare of a const that the statement before may take for its own", () => {
    for (const before of [
      "declare function take(): void",
      "let take: () => void",
      "let take: string | void",
      "let take: Promise<void>",
    ]) {
      const source = `${before}\ndeclare const on = "OrderPaid"\nexport { on }\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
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

  it("reads a / after the head of if, while or for, a block, a type assertion or a ! that starts a line as a regular expression", () => {
    for (const source of [
      "export const project = ({ note }) => {\n  if (note) /[(]/.test(note);\n};\n",
      "export const project = ({ notes }) => {\n  while (notes.length) /[(]/.test(notes.pop());\n};\n",
      "export const project = ({ notes }) => {\n  for (const note of notes) /[(]/.test(note);\n};\n",
      "export const project = async ({ notes }) => {\n  for await (const note of notes) /[(]/.test(note);\n};\n",
      "export const project = ({ note }) => {\n  const text = note\n  !/[(]/.test(text) && log(text)\n}\n",
      "export const project = ({ note }) => {\n  if (note) {\n    log(note);\n  }\n  /[(]/.test(note);\n};\n",
      "export const project = () => {}\n/[(]/.test(note)\n",
      "function helper() {}\n/[(]/.exec(note)\n",
      "const pattern = <RegExp>/[(]/;\n",
    ]) {
      expect(
        exportedLiteralOf(`${source}export const on = ["OrderPaid"];\n`, "on"),
        source,
      ).toEqual(literal(["OrderPaid"]));
    }
    expect(
      exportedLiteralOf('if (note) {}\n/\'/.test(note); export const on = ["OrderPaid"];\n', "on"),
    ).toEqual(literal(["OrderPaid"]));
  });

  it("refuses every name of a module whose brackets it cannot pair up, or that spells a name with an escape", () => {
    const placeholder = ["$", "{"].join("");
    for (const source of [
      "export const handler = () => {\n",
      "export const handler = () => {};\n});\n",
      "export const handler = (event) => [event);\n",
      'export const \\u006fn = ["OrderPaid"];\n',
      'const on = ["OrderPaid"];\nexport { o\\u006e };\n',
      // In a template's placeholder too.
      `export const on = ["OrderPaid"];\nexport const note = \`${placeholder}format(on]}\`;\n`,
      `export const on = ["OrderPaid"];\nexport const note = \`${placeholder}o\\u006e.push("OrderPlaced")}\`;\n`,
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
      'declare const on = "OrderPaid";\nexport { on };',
      "class on {}\nexport { on };",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    expect(
      exportedLiteralOf(
        'const ambient = state.declare\nconst on = ["OrderPaid"];\nexport { on };',
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
    expect(
      exportedLiteralOf(
        'import { on as trigger } from "./triggers";\nconst on = ["OrderPaid"];\nexport { on, trigger };',
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
  });

  it("refuses a list export's local that an import or any other declaration declares too", () => {
    const declaredTwice = (declaration: string) =>
      `${declaration}\nconst on = ["OrderPaid"];\nexport { on };`;
    for (const declaration of [
      'import { on } from "./triggers";',
      'import on, * as other from "./triggers";',
      "import on = Triggers.on;",
      'import defer * as on from "./triggers";',
      'import { type other, on } from "./triggers";',
      'import type, { on } from "./triggers";',
      "export default function on() {}",
      "namespace on { export const other = 1; }",
      "namespace on { type Other = string; function helper() {} }",
      "namespace on { namespace inner { export const other = 1; } }",
      "namespace on.inner { export const other = 1; }",
      "namespace on { namespace\n  inner {} }",
      "namespace on { type(); }",
      "declare namespace on { const other: number; }",
      "declare function on(): void;",
      "function helper() {} function on() {}",
      "declare function helper(): void; function on() {}",
    ]) {
      expect(exportedLiteralOf(declaredTwice(declaration), "on"), declaration).toEqual(COMPUTED);
    }
    for (const source of [
      'import type Triggers from "./triggers";\nconst type = ["OrderPaid"];\nexport { type as on };',
      'const type = ["OrderPaid"];\nexport { type as on };\ntype Trigger = string;',
      'import data from "./data.json" with { type: "json" };\nconst json = ["OrderPaid"];\nexport { json as on };',
      'import * as triggers from "./triggers";\nconst as = ["OrderPaid"];\nexport { as as on };',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
    for (const declaration of ['import type from "./triggers";', "import type = Triggers.on;"]) {
      const source = `${declaration}\nconst type = ["OrderPaid"];\nexport { type as on };`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    expect(
      exportedLiteralOf('const on = ["OrderPaid"];\nexport { on };\nnamespace on', "on"),
    ).toEqual(COMPUTED);
  });

  it("counts no declaration of types alone as binding a list export's local", () => {
    for (const declaration of [
      'import type { on } from "./triggers";',
      'import { type on } from "./triggers";',
      'import { type on as on, other } from "./triggers";',
      'import type on from "./triggers";',
      'import type * as on from "./triggers";',
      'import type on = require("./triggers");',
      "type on = readonly string[];",
      "interface on {}",
      "namespace on {}",
      "namespace on {\n  export type Trigger = string\n  export interface Policy { trigger: Trigger }\n}",
      "namespace on { type Trigger = string; interface Policy {} }",
      "namespace on { namespace inner {} export namespace other.inner {} }",
      "namespace on.inner {}",
      "namespace on\n{}",
      "declare namespace on {}",
      "module on {}",
      "declare module on.inner { type Trigger = string }",
    ]) {
      const source = `${declaration}\nconst on = ["OrderPaid"];\nexport { on };`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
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
      'export const on = "OrderPaid" as Offset<-1>;',
      'export const on = ["OrderPaid"] as const as readonly Extract<Event["type"], string>[];',
      'export const on = ["OrderPaid"] satisfies\n  readonly string[];',
      'export const on = ["OrderPaid"] satisfies ReadonlyArray<\n  Event["type"]\n>;',
      'export const on = ["OrderPaid"] satisfies Triggers\n  & Iterable<string>;',
      'export const on = ["OrderPaid"] as unknown as () => string[];',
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
      'export const on = ["OrderPaid"]!;',
      'export const on = "OrderPaid" as any - 1;',
      'export const on = "OrderPaid" as Cents<2> - 1;',
      'export const on = "OrderPaid" as string > "OrderPlaced";',
      'export const on = "OrderPaid" as any < 1;',
      'export const on = "OrderPaid" as any < 1 as boolean;',
      'export const on = "OrderPaid" as any < 1',
      'export const on = "OrderPaid" as any < 1\nexport const other = 1',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("reads a literal in parentheses or after a type assertion, and nothing else they hold", () => {
    for (const source of [
      'export const on = ("OrderPaid");',
      'export const on = (("OrderPaid" as const));',
      'export const on = (["OrderPaid"]) as const;',
      'export const on = <const>["OrderPaid"];',
      'export const on = <readonly string[]>["OrderPaid"]',
      'export const on = <ReadonlyArray<Event["type"]>>(["OrderPaid"]);',
      'export const on = (<const>["OrderPaid"]) satisfies readonly string[];',
      'const triggers = <const>["OrderPaid"]\nexport { triggers as on }\n',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(
        literal(source.includes("[") ? ["OrderPaid"] : "OrderPaid"),
      );
    }
    for (const source of [
      'export const on = ("OrderPlaced", "OrderPaid");',
      'export const on = ("OrderPaid")("OrderPlaced");',
      "export const on = ();",
      "export const on = {};",
      'export const on = [("OrderPaid")];',
      "export const on = <const>triggers;",
      'export const on = <const>["OrderPaid"] + "";',
      'export const on = <const ["OrderPaid"];',
      'export const on = <Trigger - "OrderPaid";',
      "export const on = <T,>(trigger: T) => trigger;",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("refuses a literal its module may change, or hands to a function or a variable", () => {
    const placeholder = ["$", "{"].join("");
    for (const source of [
      'export const on = ["OrderPlaced"];\non.push("OrderPaid");',
      'export const on = ["OrderPlaced"]\non[1] = "OrderPaid"',
      'export const on = ["OrderPlaced"];\nObject.assign(on, ["OrderPlaced", "OrderPaid"]);',
      'export const on = ["OrderPlaced"];\nconst triggers = on;\ntriggers.push("OrderPaid");',
      'export const on = ["OrderPlaced"];\nconst config = { on };',
      'export const on = ["OrderPlaced"];\n(paid ? on : []).push("OrderPaid");',
      'export const on = ["OrderPlaced"];\nimport { run } from "./run";\non.push("OrderPaid");',
      'export const on = ["OrderPlaced"];\non?.push("OrderPaid");',
      'export const on = ["OrderPlaced"];\nexport const handler = () => {\n  on.length = 0;\n};',
      'export const on = ["OrderPlaced"];\nexport const handler = () => {\n  {\n    const on = [];\n  }\n  on.push("OrderPaid");\n};',
      `export const on = ["OrderPlaced"];\nconst note = \`${placeholder}on.push("OrderPaid")}\`;`,
      'export const on = ["OrderPaid"];\nvar on;',
      'const triggers = ["OrderPlaced"];\ntriggers.push("OrderPaid");\nexport { triggers as on };',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    expect(
      exportedLiteralOf(
        'export const formerly = ["OrderCreated"];\nformerly.splice(0);',
        "formerly",
      ),
    ).toEqual(COMPUTED);
    for (const body of [
      ...["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin"].map(
        (member) => `on.${member}("OrderPaid");`,
      ),
      ...["=", "+=", "-=", "**=", "/=", "<<=", ">>=", ">>>=", "&&=", "||=", "??="].map(
        (assignment) => `on.length ${assignment} 1;`,
      ),
      "on.length++;",
      "--on.length;",
      "delete on.length;",
      'on[0] = "OrderPaid";',
      'on[0] += "OrderPaid";',
      "on[0]--;",
      "++on[0];",
      "delete on[0];",
      'on?.[0] = "OrderPaid";',
      'on["push"]("OrderPaid");',
      'on["push"]?.("OrderPaid");',
      'on["push"]<string>("OrderPaid");',
      'on["push"]`OrderPaid`;',
      'on[0]! = "OrderPaid";',
      '(on[0]) = "OrderPaid";',
      "((on.length)) = 0;",
      '(on[0] as string) = "OrderPaid";',
      '(on[0] satisfies string) = "OrderPaid";',
      '(<string>on[0]) = "OrderPaid";',
      '(on[0]!) = "OrderPaid";',
      "(on[0])++;",
      "++(on[0]);",
      "delete (on[0] as string);",
      'export const handler = () => {}\n;(on[0]) = "OrderPaid";',
      'export const handler = () => {\n  if (paid) {}\n  (on[0]) = "OrderPaid";\n};',
      `export const note = \`${placeholder}(on[0]) = "OrderPaid"}\`;`,
      `export const note = \`${placeholder}[on[0]] = ["OrderPaid"]}\`;`,
      '[on[0]] = ["OrderPaid"];',
      "[first, on[1]] = [on[1], first];",
      '({ first: on[0] } = { first: "OrderPaid" });',
      '[...on] = ["OrderPaid"];',
      'for (on[0] of ["OrderPaid"]) {}',
      "for (on[0] in triggers) {}",
      'for ([on[0]] of [["OrderPaid"]]) {}',
      'Reflect.set(on, 0, "OrderPaid");',
      "Object.setPrototypeOf(on, null);",
      "makeHandler(on);",
      "export const config = paid ? on : [];",
      "export const config = on || [];",
      `export const note = \`${placeholder}on}\`;`,
      "export default [on];",
      "export default [handler, on, project];",
      "export default make({ on });",
      'export default { on, handler() {\n  this.on.push("OrderPaid");\n} };',
      'on = ["OrderPaid"];',
      "on++;",
      '(on).push("OrderPaid");',
      '(on as string[]).push("OrderPaid");',
      '(<string[]>on).push("OrderPaid");',
      'on!.push("OrderPaid");',
      '(on as string[])[0] = "OrderPaid";',
      "(on!).length = 0;",
      "++(on as string[]).length;",
      "(on as string[]) = [];",
      "send(on as string[]);",
      "send((on));",
      "export const triggers = on as string[];",
      '[...(on)] = ["OrderPaid"];',
      "for (on of batches) {}",
      'for (const trigger of on ?? (on = ["OrderPaid"])) {}',
      "for (const trigger of on ?? on.splice(0)) {}",
      'for (const trigger of on = ["OrderPaid"]) {}',
      "for (const trigger of on as string[]) on.push(trigger);",
      "for await (on[0] of batches) {}",
      'export const label = typeof on.push("OrderPaid");',
      // A callback may get the array itself, past the element and its index.
      "on.forEach((trigger, index, all) => all.pop());",
      "on.reduce((count, trigger, index, all) => all.pop(), 0);",
      "on.map((...args) => args);",
      "on.map(function (trigger) {\n  return arguments;\n});",
      "on.map(format);",
      "on.map((format));",
      "on.map<string>((trigger) => trigger);",
      "on.map?.((trigger, index, all) => all.pop());",
      "on.map((trigger, index, all): number => all.pop());",
      "export const each = on.forEach;",
      "on.constructor.prototype.push = null;",
    ]) {
      const source = `export const on = ["OrderPlaced"];\n${body}`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("reads a literal its module only reads: an element, a member that changes nothing, a spread, a comparison, its type, a loop over it or a property exported by default", () => {
    const placeholder = ["$", "{"].join("");
    for (const body of [
      "export const project = ({ event }) => {\n  if (on.includes(event.type)) return 1;\n};",
      "export const triggers = [...on];",
      "export const call = take(...on);",
      "export default { on };",
      "export default {\n  handler: () => {},\n  on,\n};",
      "export default { triggers: on };",
      "export default { on };\nexport function label(this: { type: string }) {\n  return this.type;\n}",
      "export const first = on[0];",
      "export const first = on[0]",
      "export const first = on?.[0];",
      "export const first = on[0]!;",
      "export const first = await (on)[0];",
      "export const size = on[0]?.length;",
      'export const label = on[0] + (on.length > 1 ? "s" : "");',
      "export const last = on[on.length - 1];",
      "export const first = (type) => type === on[0];",
      "export const same = (other) => on === other || other != on;",
      "export const legacy = (table) => on[0] in table;",
      'export const legacy = (table) => (on[0] ?? "OrderPlaced") in table;',
      "export const count = on.length",
      "export const many = on.length > 1 && on.length >= 2 && on.length <= 3 && on.length < 4;",
      "export const text = on.length.toString();",
      "export const first = on?.at(0);",
      "export const has = on.includes?.(type);",
      'export const joined = on.join(", ");',
      "export const sorted = on.toSorted();",
      "export const lower = on.at(0)!.toLowerCase();",
      "export const take = () => send(on[0]);",
      "export const take = () => send(on.length) as number;",
      "export const take = () => (on[0] as string);",
      "export const handler = () => {\n  if (on.length) ++count;\n  while (on[0]) --count;\n};",
      "export const handler = () => {\n  const size = on.length\n  ++count\n};",
      `export const note = \`${placeholder}on.join(", ")}\`;`,
      "export const any = (type) => on.some((trigger) => trigger === type);",
      "export const any = (type) => on.some(trigger => trigger === type);",
      "export const any = (type) => on.some(async (trigger) => trigger === type);",
      "export const any = (type) => on.some(async trigger => trigger === type);",
      "export const any = (type) => on.some(async => async === type);",
      "export const any = (type) => on?.some((trigger) => trigger === type);",
      "export const any = (type) => on.some?.((trigger) => trigger === type);",
      "export const all = on.every((trigger, index) => index >= 0);",
      "export const names = on.map(({ length }, index) => length + index);",
      "export const names = on.map(([first, second], index) => first + second + index);",
      "export const total = on.reduce((count, trigger, index) => count + index, 0);",
      "export const total = on.reduce(\n  (\n    count: number,\n    trigger: string,\n    index: number,\n  ) => count + index,\n  0,\n);",
      "export const kind = typeof on;",
      "export const has = (type) => (on as readonly string[]).includes(type);",
      "export const has = (type) => (<readonly string[]>on).includes(type);",
      "export const has = (type) => on!.includes(type);",
      "export const first = (on satisfies readonly string[])[0];",
      "export const count = (on).length;",
      "export const copy = [...(on as string[])];",
      "export type Trigger = typeof on[number];",
      "export const handler = () => {\n  for (const trigger of on) log(trigger);\n};",
      ...[
        "on ?? []",
        "on ?? [null]",
        "on as readonly string[]",
        "on as const",
        "on satisfies readonly string[]",
        "on!",
        "on! ?? []",
        "on as string[] ?? []",
      ].flatMap((loop) => [
        `export const handler = () => {\n  for (const trigger of ${loop}) log(trigger);\n};`,
        `export const handler = async () => {\n  for await (const trigger of ${loop}) log(trigger);\n};`,
      ]),
      "export const handler = async () => {\n  for await (const trigger of on) log(trigger);\n};",
    ]) {
      const source = `export const on = ["OrderPlaced"];\n${body}`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPlaced"]));
    }
    const upcasts = [
      'export const merged = ["OrderRejected"];',
      "export const upcasts = [",
      '  (payload, { type }) => ({ ...payload, by: merged.includes(type) ? "shop" : "customer" }),',
      "];",
    ].join("\n");
    expect(exportedLiteralOf(upcasts, "merged")).toEqual(literal(["OrderRejected"]));
    const renamed = [
      'export const formerly = ["OrderCreated"];',
      "export const upcasts = [(payload, { type }) => ({ ...payload, legacy: type === formerly[0] })];",
    ].join("\n");
    expect(exportedLiteralOf(renamed, "formerly")).toEqual(literal(["OrderCreated"]));
  });

  it("reads a literal whose name stands for something else wherever its module names it again", () => {
    for (const source of [
      'export const on = ["OrderPaid"];\nexport const handler = ({ event }) => event.on;',
      'export const on = ["OrderPaid"];\nexport const handler = ({ event }) => event?.on;',
      'export const on = ["OrderPaid"] as const;\nexport const handler = (trigger: (typeof on)[number]) => trigger;',
      'export const on = ["OrderPaid"];\nexport const view = { on: "OrderPaid", other: 1 };',
      'export const on = ["OrderPaid"];\nexport const handler = (row: { on?: string; at: number }) => row.at;',
      'export const on = ["OrderPaid"];\nexport const emitter = { on(event: string) { return event; } };',
      'const triggers = ["OrderPaid"];\nexport { triggers as on };\nexport * as triggers from "./triggers";',
      'export const on = ["OrderPaid"];\nexport const handler = () => (on ? 1 : 0);',
      ...["const", "let", "var", "function", "class"].map(
        (word) =>
          `export const on = ["OrderPaid"];\nexport const handler = () => {\n  ${word} on${word === "function" ? "() {}" : word === "class" ? " {}" : " = []"}\n  return on;\n};`,
      ),
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
  });

  it("reads a literal whose name a parameter or an inner declaration binds again, whatever its code does with that", () => {
    const placeholder = ["$", "{"].join("");
    for (const body of [
      "export const handler = ({ on }: Args) => on;",
      "export const handler = (on) => on",
      "export const handler = (on) => send(on);",
      'export const pick = (paid) => (paid ? (on) => on.push("OrderPlaced") : null);',
      'export const handler = (on) => {\n  on.push("OrderPlaced");\n};',
      'export function handler(on) {\n  on.push("OrderPlaced");\n}',
      'export function handler(on) {\n  const size = on.length;\n  on.push("OrderPlaced");\n}',
      "export function isList(on: unknown): on is string[] {\n  return Array.isArray(on);\n}",
      "export const handler = ({ event: { on }, item }) => on.push(item);",
      'export const handler = ({ triggers: on }) => on.push("OrderPlaced");',
      'export const handler = ({ [key]: on }) => on.push("OrderPlaced");',
      'export const handler = ({ on = [] }) => on.push("OrderPlaced");',
      "export const handler = ({ ...on }) => on;",
      "export const handler = ([first, , ...on]) => on.push(first);",
      'export const handler = (on = []) => on.push("OrderPlaced");',
      'export const handler = (...on) => on.push("OrderPlaced");',
      'export const handler = (counts: Map<string, number>, on: string[]) => on.push("OrderPlaced");',
      'export const handler = (paid = total > 0, on = []) => on.push("OrderPlaced");',
      "export const handler = (on, first = on[0]) => first;",
      'export const handler = async (on): Promise<number> => on.push("OrderPlaced");',
      "export const handler = <T,>(on: T[], item: T) => on.push(item);",
      "export function handler<T>(on: T[], item: T): number {\n  return on.push(item);\n}",
      "export const handler = (items) => items.map(on => on.length);",
      'export const handler = on => on.push("OrderPlaced");',
      'export class Handler {\n  handle(on: string[]): void {\n    on.push("OrderPlaced");\n  }\n}',
      'export const handler = {\n  handle(on) {\n    on.push("OrderPlaced");\n  },\n};',
      'export class Handler { first() {} handle(on) { on.push("OrderPlaced"); } }',
      'try {\n  run();\n} catch (on) {\n  on.push("OrderPlaced");\n}',
      'export const handler = (args) => {\n  const { on } = args;\n  on.push("OrderPlaced");\n};',
      'export const handler = (args) => {\n  const [on] = args;\n  on.push("OrderPlaced");\n};',
      "export const handler = () => {\n  const first = 1\n  function on() {}\n  return on\n};",
      "export const handler = () => {\n  async function on() {}\n  return on;\n};",
      "export const handler = () => {\n  function* on() {}\n  return on;\n};",
      "export const handler = ({ bus }) => {\n  bus.subscribe(on)\n  bus.start()\n  function on(event) {}\n}",
      `export const handler = (on) => \`${placeholder}on.push("OrderPlaced")}\`;`,
      `export const note = \`${placeholder}(on): number => on.push("OrderPlaced")}\`;`,
      'const ok = paid ? 1 : 2; export const handler = (on): number => on.push("OrderPlaced");',
      'const ok = paid ? 1 : 2\nexport const handler = (on): number => on.push("OrderPlaced")',
      'export const handlers = [paid ? 1 : 2, (on): number => on.push("OrderPlaced")];',
      "declare function take(on: string[]): void",
    ]) {
      const source = `export const on = ["OrderPaid"];\n${body}`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
    // In the module's first statement too, after a comment on a line of its own.
    expect(
      exportedLiteralOf(
        '// Settles orders.\nexport const handler = (on): number => on.push("OrderPlaced")\nexport const on = ["OrderPaid"]\n',
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
  });

  it("refuses a literal its module changes outside the scopes that bind its name again", () => {
    for (const body of [
      'export const handler = (on) => on\non.push("OrderPaid")',
      'export const handler = (on) => on; on.push("OrderPaid");',
      'export const handler = on => on;\non.push("OrderPaid");',
      'export const handler = (on) => {}\n(on as string[]).push("OrderPaid");',
      "export const pick = (paid) => (paid ? make(paid)(on) : (rest) => on.push(rest));",
      'if (isEmpty(on)) {\n  on.push("OrderPaid");\n}',
      'export const handlers = [(on) => on, on.push("OrderPaid")];',
      'export const pick = ((on) => on)(on.push("OrderPaid"));',
      'export const pick = (paid) => (paid ? (on) => on : on.push("OrderPaid"));',
      'export const count: (on: string[]) => number = on.push("OrderPaid");',
      "export const handler = (event): ((on: string[]) => void) => on.push(event);",
      "export const handler = (event): (on: string[]) => void => on.push(event);",
      "export const handler = (event) => run<(on: string[]) => void>(on);",
      'export function handler(): (on: string[]) => void {\n  on.push("OrderPaid");\n}',
      "export const handler = (event) => [event].forEach((item) => on.push(item));",
      "export function handler(triggers) {\n  on.push(triggers);\n}",
      "export const handler = ({ on: triggers }) => on.push(triggers);",
      'export const handler = ({ items = on }) => items.push("OrderPaid");',
      'export const handler = (make = create<Event, on>()) => on.push("OrderPaid");',
      "export const pick = (paid) => (paid ? (on) : (rest) => on.push(rest));",
      "switch (kind) {\n  case take(on): {\n    break;\n  }\n}",
      "export class Handler extends mixin(on) {}",
      'export const handler = () => {\n  take(on)\n  {\n    on.push("OrderPaid");\n  }\n};',
      'if (on) {\n  on.push("OrderPaid");\n}',
      "for await (on of batches) {\n}",
      "export const handler = (event): typeof on => on.push(event);",
      'declare function take(on: string[]): void;\n{\n  on.push("OrderPaid");\n}',
      'export const handler = () => {\n  const kinds = ["OrderPaid"] as const\n  on.push("OrderPlaced")\n};',
      'export const handler = () => {\n  const expected = schema.const\n  on.push("OrderPlaced")\n};',
      'export const handler = () => {\n  const identity = <const on,>(value) => value;\n  on.push("OrderPlaced");\n};',
      'export const handler = () => {\n  const greet = function on() {};\n  on.push("OrderPlaced");\n};',
      'export const handler = () => {\n  const Kind = class on {};\n  on.push("OrderPlaced");\n};',
      'export const handler = () => {\n  for (; on.push("OrderPlaced") < 2; function on() {}) {}\n};',
      'export const handler = () => {\n  for (; on.push("OrderPlaced") < 2; class on {}) {}\n};',
    ]) {
      const source = `export const on = ["OrderPlaced"];\n${body}`;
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
      'export const identity: <const T>(value: T) => T = (value) => value, on = ["OrderPaid"];',
      'export const pick: <A, const B>(a: A, b: B) => B = (a, b) => b, on = ["OrderPaid"];',
      'export const expected = schema.const, on = ["OrderPaid"];',
      'export const expected = schema?.const, on = ["OrderPaid"];',
      'export const triggers = await import("./triggers"), on = ["OrderPaid"];',
      'export const directory = import.meta.dirname, on = ["OrderPaid"];',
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
      "declare global {\n  export const on: string[];\n}\nexport {};\n",
      "export type Triggers = { on: string[] };\nexport interface Handler { (on: string): void }\n",
      'export * as helpers from "./helpers";\nexport const handler = () => {};\n',
      'export type * from "./triggers";\n',
      "export namespace on { export type Trigger = string; }\n",
      "export declare namespace on {}\n",
      "export module on { export type Trigger = string; }\n",
      "export @sealed class Order {}\n",
      "export @sealed",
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
      'export const [on] = ["OrderPaid", "OrderPlaced"];',
      'export const { length: on } = "OrderPaid";',
      'export const [on] = "OrderPaid";',
      'export declare const on: Trigger;\ntype Trigger = "OrderPaid";',
      "export namespace on { export const other = 1; }",
      // Nothing is exported at run time, though the type says so.
      'export declare const on = "OrderPaid";',
      'export declare const on = ["OrderPaid"] as const;',
      "export declare namespace on { const other: number; }",
      "export module on { export const other = 1; }",
      "export @sealed class on {}",
      "export @sealed abstract class on {}",
      "export @sealed\nclass on {}",
      'export @register({ on: ["OrderPaid"] }) @sealed class on {}',
      "export @(decorators.sealed) class on {}",
      "export @decorators.class class on {}",
      "export @Entity<Order>() class on {}",
      "@sealed export class on {}",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
    expect(exportedLiteralOf("export @sealed abstract class formerly {}", "formerly")).toEqual(
      COMPUTED,
    );
  });

  it("tells what a module exports by name from what it re-exports whole", () => {
    const exports = readExports(
      [
        'import { s } from "./s";',
        'import t, * as u from "./t";',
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
        "export @sealed class S {}",
        "export module T { export const u = 1; }",
        "export let v: number; v = 0, w = 1;",
        "export const x = y ? z : await\n  load(), aa = 1;",
      ].join("\n"),
    );
    expect([...exports.names].sort()).toEqual(
      [
        "a",
        "aa",
        "b",
        "c",
        "d",
        "default",
        "f",
        "g",
        "h",
        "j",
        "n",
        "Q",
        "S",
        "T",
        "v",
        "x",
      ].sort(),
    );
    expect(exports.reExportsAll).toBe(true);
    for (const source of [
      'const triggers = ["OrderPaid"];\nexport { triggers as "o\\u006e" };',
      "export = handlers;",
      "export = class SourceMap {}",
      "export as namespace Bounda;",
    ]) {
      expect([...readExports(source).names], source).toEqual([]);
    }
    expect(readExports('export type * from "./r";').reExportsAll).toBe(false);
    expect(readExports('export * as r from "./r";').reExportsAll).toBe(false);
  });

  it("names no type argument, parameter or default export's own name as an export", () => {
    const exports = readExports(
      [
        "export const lookup = new Map<string, Array<string>>();",
        "export const cache = new Map<string, number>();",
        "export const make = (): Map<string, number> => new Map();",
        "export const handlers = { paid } satisfies Record<string, Handler>;",
        "export default function handle() {}",
        "export class Order {}",
        'const type = "OrderPaid";',
        "export { type };",
      ].join("\n"),
    );
    expect([...exports.names].sort()).toEqual(
      ["cache", "default", "handlers", "lookup", "make", "Order", "type"].sort(),
    );
  });

  it("reads a module cut short or half written as it is being written", () => {
    for (const source of [
      'export const on = ["OrderPaid"];\nexport function',
      'export const on = ["OrderPaid"];\nexport enum',
      'export const on = ["OrderPaid"];\nexport namespace',
      'export const on = ["OrderPaid"];\nexport function;',
      'export const on = ["OrderPaid"];\nexport const made = make<>();',
      'export const\nexport const on = ["OrderPaid"];\n',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
    expect(
      exportedLiteralOf(
        'export const on = ["OrderPaid"] satisfies readonly\nexport const formerly = ["OrderCreated"];\n',
        "formerly",
      ),
    ).toEqual(literal(["OrderCreated"]));
    expect(exportedLiteralOf("export const handler = () => {},", "on")).toEqual(ABSENT);
    // What a member is about to name may change the literal.
    expect(
      exportedLiteralOf('export const on = ["OrderPaid"];\nexport const count = on.', "on"),
    ).toEqual(COMPUTED);
    expect([...readExports("export const handler = () => {};\nexport { on").names]).toEqual([
      "handler",
      "on",
    ]);
    // What `export * as` is about to name may be any name.
    expect(exportedLiteralOf('export const on = ["OrderPaid"];\nexport * as', "on")).toEqual(
      COMPUTED,
    );
  });
});
