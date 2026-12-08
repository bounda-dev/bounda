import { describe, expect, it } from "vitest";
import { readExports } from "./literal-export.ts";

const exportedLiteralOf = (source: string, name: string) => readExports(source).literalOf(name);
const literal = (value: string | readonly string[]) => ({ kind: "literal", value });
const COMPUTED = { kind: "computed" };
const ABSENT = { kind: "absent" };

// Reading a module four times as long takes about four times as long when the reader is linear,
// and sixteen times when it is quadratic. A ratio, unlike a budget in milliseconds, holds on a slow
// machine and under instrumentation; each time is the best of a few runs, over modules long enough
// that a pause of the machine, as the other test files running beside it make, weighs little, and
// a ratio a pause still raised past the bound is measured again, a few times at most: a pause only
// ever raises it, and a quadratic reader's never comes down to a linear one's.
const LINEAR_GROWTH = 8;
const RUNS = 5;
const ATTEMPTS = 3;
const SIZE = 2_000;

const readTime = (source: string): number => {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < RUNS; run += 1) {
    const start = performance.now();
    exportedLiteralOf(source, "on");
    best = Math.min(best, performance.now() - start);
  }
  return best;
};

const growth = (moduleOf: (size: number) => string): number => {
  let smallest = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < ATTEMPTS && smallest >= LINEAR_GROWTH; attempt += 1) {
    smallest = Math.min(smallest, readTime(moduleOf(4 * SIZE)) / readTime(moduleOf(SIZE)));
  }
  return smallest;
};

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
    // A number's sign in a literal type, and a default in an async arrow's type parameters.
    for (const declared of [
      "export const pick = <T extends -1, on = T>(x: T): on => x as never;",
      "export const pick = <T extends 1 | -1n, on = T>(x: T): on => x as never;",
      "export const pick = f<-1, on>(x);",
      "export const pick = async <T, on = T>(x: T): Promise<on> => x as never;",
      "export const pick = async <T, on = T>(x: T) => x;",
    ]) {
      const source = `${declared}\nconst on = ["OrderPaid"];\nexport { on };\n`;
      expect([...readExports(source).names].sort(), source).toEqual(["on", "pick"]);
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
    // After an operand a `-` subtracts, so a `<` before it compares.
    expect([...readExports("export const a = x < -1, w = b > (c);\n").names]).toEqual(["a", "w"]);
    // A `<` after a function named `async` compares unless an arrow follows.
    expect([...readExports("export const a = async < b, w = c > (d);\n").names]).toEqual([
      "a",
      "w",
    ]);
    // After an operand a `<` that meets a `=` compares, though a `>` closed another before it.
    expect([
      ...readExports("export const a = x < y < z, b = y > x < z, c = z > (x);\n").names,
    ]).toEqual(["a", "b", "c"]);
    // A call's type arguments close before the `>` that compares what it returns.
    expect(
      exportedLiteralOf(
        'export const late = elapsed<Duration>(order) > limit;\nexport const on = ["OrderPaid"];\n',
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
  });

  it("reads a module without semicolons in time linear in its length", () => {
    const moduleOf = (size: number) =>
      `${Array.from(
        { length: size },
        (_, index) =>
          `const small${index} = total < ${index}\nconst isSmall${index} = (n: number): boolean => n < ${index}\n`,
      ).join("")}export const on = ["OrderPaid"]\n`;
    expect(exportedLiteralOf(moduleOf(SIZE), "on")).toEqual(literal(["OrderPaid"]));
    expect(growth(moduleOf)).toBeLessThan(LINEAR_GROWTH);
  });

  it("reads a module that declares one name many times in time linear in its length", () => {
    // Long enough that work quadratic in the declarations outweighs reading them.
    const moduleOf = (size: number) =>
      `const x = ${"a, ".repeat(4 * size)}d\nexport const on = ["OrderPaid"]\n`;
    expect(exportedLiteralOf(moduleOf(SIZE), "on")).toEqual(literal(["OrderPaid"]));
    expect(growth(moduleOf)).toBeLessThan(LINEAR_GROWTH);
  });

  it("reads a module in time linear in its length however many < go unclosed", () => {
    const declared = '\nexport const on = ["OrderPaid"]\n';
    const shapes: Readonly<Record<string, (size: number) => string>> = {
      comparisons: (size) => `const x = ${"a < ".repeat(size)}b${declared}`,
      members: (size) =>
        `const x = ${Array.from({ length: size }, (_, index) => `a${index} < b${index}.c`).join(" . ")}${declared}`,
      conditionals: (size) => `const x = ${"c ? (a) : b < ".repeat(size)}d${declared}`,
      clauses: (size) => `const x = ${"x as A < ".repeat(size)}b${declared}`,
      defaults: (size) => `const x = ${"a < b = c, ".repeat(size)}d${declared}`,
      calls: (size) => `const x = ${"a < f<T>(b) < ".repeat(size)}c${declared}`,
      lineDivisions: (size) => `const x = total\n${"  / 2 /\n".repeat(size)}  3${declared}`,
      nestedTypes: (size) =>
        `export const on = ["OrderPaid"] satisfies ${"Array<".repeat(size)}string${">".repeat(size)}\n`,
    };
    for (const [shape, moduleOf] of Object.entries(shapes)) {
      expect(exportedLiteralOf(moduleOf(SIZE), "on"), shape).toEqual(literal(["OrderPaid"]));
      expect(growth(moduleOf), shape).toBeLessThan(LINEAR_GROWTH);
    }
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
      "satisfies ReadonlyArray<\n  string\n>",
    ]) {
      for (const following of [
        "function helper() {}",
        "run()",
        "type Trigger = 1",
        "class Trigger {}",
        "// a note\nfunction helper() {}",
        "/* a note */ run()",
        // Neither a call, an element access nor a tag applies to an as or satisfies expression.
        "  [0]",
        "[1, 2].forEach((n) => n)",
        "  (other)",
        "(globalThis as { ready?: boolean }).ready = true",
        "`OrderPlaced`",
      ]) {
        const source = `export const on = ["OrderPaid"] ${clause}\n${following}\n`;
        expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
        const listed = `const on = ["OrderPaid"] ${clause}\n${following}\nexport { on };\n`;
        expect(exportedLiteralOf(listed, "on"), listed).toEqual(literal(["OrderPaid"]));
      }
      for (const following of ["  .filter(Boolean)", "  + suffix", "  ?? []"]) {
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
    // A conditional's branch, read as a type after its `:`, goes on with a call, an element access
    // or a tag on the next line.
    for (const following of ["  [0]", "  (other)", "`OrderPlaced`"]) {
      const source = `export const pick = ready ? (rows) : backup\n${following}, on = ["OrderPaid"]\n`;
      expect([...readExports(source).names], source).toEqual(["pick", "on"]);
    }
  });

  it("reads a type clause on past a line break after a token that leaves its type unfinished", () => {
    for (const clause of [
      "as Trigger |",
      "satisfies Triggers &",
      "as Events.",
      "as () =>",
      "as readonly",
      "satisfies keyof",
    ]) {
      const source = `export const on = ["OrderPaid"] ${clause}\n  Other, other = 1;\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
      expect([...readExports(source).names], source).toEqual(["on", "other"]);
    }
  });

  it("takes a function or a class after a void or a ! that starts an expression for an expression, which declares nothing", () => {
    for (const source of [
      'const on = ["OrderPaid"]\nvoid function on() {}\nexport { on }\n',
      'const on = ["OrderPaid"]\n!\nfunction on() {}\nexport { on }\n',
      '!\nfunction helper() {}\nexport const on = ["OrderPaid"]\n',
      'void\nmain()\nexport const on = ["OrderPaid"]\n',
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
    }
  });

  it("reads a void that may be the operator, after a conditional's :, |, & or =>, as going on with the next line", () => {
    for (const after of [
      "paid ? 1 : void",
      "paid ? 1 : void!",
      "flags | void",
      "flags & void",
      "() => void",
    ]) {
      for (const declaration of ["function on() {}", "async function on() {}", "class on {}"]) {
        const source = `const on = ["OrderPlaced"]\nconst picked = ${after}\n${declaration}\nexport { on }\n`;
        expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPlaced"]));
      }
      const source = `export const picked = ${after}\nrun, on = ["OrderPaid"]\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });

  it("reads a module or a namespace that names nothing after it as an expression statement, as any other", () => {
    // A line break after a `void` that may end a type ends a statement, so the function after it
    // binds `on` again.
    for (const statement of ["module.exports", "namespace.handler", "handlers.paid"]) {
      const source = `const on = ["OrderPaid"]\n${statement} = () => void\nfunction on() {}\nexport { on }\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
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

  it("reads a / after a non-null assertion, a property named like a keyword, type arguments or an operand that ends the line before as a division", () => {
    for (const source of [
      "const total = 10\nconst half = total\n  / 2 + (total / 3)\n",
      "export const project = ({ total, count }) => total\n  / (count / 2)\n",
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
    // A quote or a backtick in it would hide what follows, were it read as a division.
    for (const before of [
      "function log(): void {}",
      "type Row = { id: string }",
      "switch (kind) { case 1: {}\n}",
      'import { log } from "./log"',
      "type Row = string",
      "let rows: string[]",
    ]) {
      for (const pattern of ["/`/", "/'/", '/"/']) {
        for (const after of [
          ".test(note);",
          " .test(note)\n",
          "[Symbol.match](note)\n",
          " // a comment\n",
        ]) {
          const source = `${before}\n${pattern}${after} export const on = ["OrderPaid"]\nexport const project = () => {}\n`;
          expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
        }
      }
    }
  });

  it("refuses every name of a module whose brackets it cannot pair up, or that spells a name with an escape", () => {
    for (const source of [
      "export const handler = () => {\n",
      "export const handler = () => {};\n});\n",
      "export const handler = (event) => [event);\n",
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
      "const small = amount as Cents<2> < limit;\nfunction on() {}\nsmall > (limit);",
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
      'export const on = "OrderPaid" as Offset<Cents extends -1 ? 0 : 1>;',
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
      // Nested as deep as no module is, though not past what the stack holds.
      `export const on = ${"(".repeat(2_000)}["OrderPaid"]${")".repeat(2_000)};`,
      `export const on = ${"<const>".repeat(2_000)}["OrderPaid"];`,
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

  it("reads the literal a top-level declaration holds, whatever the module does with it after, which the start holds it to", () => {
    const placeholder = ["$", "{"].join("");
    for (const body of [
      'on.push("OrderPaid");',
      'on[0] = "OrderPaid";',
      "track(on);",
      "export const size = grow<string>(on).length;",
      "export const size = lib.default(on).length;",
      `export const label = \`reacts to ${placeholder}on}\`;`,
      'import "./side-effect"\n(on as string[]).push("OrderPaid")',
      'type Row = { id: string }\n(on as string[]).push("OrderPaid")',
      'const pick = (on: { default: string }) => on.default\non.push("OrderPaid")',
      'let first: string\n(on[0]) = "OrderPaid"',
      "export const handler = () => {\n  const on = [];\n  return on;\n};",
      'export function handler(on) {\n  on.push("OrderPaid");\n}',
    ]) {
      const source = `export const on = ["OrderPlaced"]\n${body}\n`;
      expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPlaced"]));
      const listed = `const on = ["OrderPlaced"]\n${body}\nexport { on }\n`;
      expect(exportedLiteralOf(listed, "on"), listed).toEqual(literal(["OrderPlaced"]));
    }
    expect(
      exportedLiteralOf(
        'export const formerly = ["OrderCreated"]\nformerly.splice(0)\n',
        "formerly",
      ),
    ).toEqual(literal(["OrderCreated"]));
    expect(
      exportedLiteralOf(
        'export const merged = ["OrderImported"]\nimport type { Event } from "./+types/order-placed"\n(merged as string[]).push("OrderCopied")\n',
        "merged",
      ),
    ).toEqual(literal(["OrderImported"]));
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
    // Class fields named like declaration words declare nothing at the top level.
    expect(
      exportedLiteralOf(
        'class Tracker {\n  let\n  on = 1\n}\nexport const on = ["OrderPaid"]\n',
        "on",
      ),
    ).toEqual(literal(["OrderPaid"]));
  });

  it("counts a destructuring's key or default named like the export only where nothing else declares the name", () => {
    for (const pattern of [
      "const { on: handlers } = config",
      "const { on: { first } } = config",
      "const [first = on[0]] = rows",
      "const { first = on } = config",
      "export const { on: renamed } = config",
    ]) {
      for (const source of [
        `const on = ["OrderPaid"]\nexport { on }\n${pattern}\n`,
        `${pattern}\nconst on = ["OrderPaid"];\nexport { on };\n`,
        `export const on = ["OrderPaid"]\n${pattern}\n`,
        `const triggers = ["OrderPaid"]\nexport { triggers as on }\n${pattern}\n`,
      ]) {
        expect(exportedLiteralOf(source, "on"), source).toEqual(literal(["OrderPaid"]));
      }
    }
    for (const source of [
      "const { on } = config;\nexport { on };",
      "const { trigger: on } = config;\nexport { on };",
      "export const { on } = config;",
      "export const { on } = config, { on: other } = rest;",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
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

  it("ends a statement at a line break after a property named like a keyword, as after any name", () => {
    for (const source of [
      "export const pick = lib.default\nrun, other = 1\n",
      "export const pick = lib?.new\nrun, other = 1\n",
      "export const pick = (row) => row.readonly\nrun, other = 1\n",
      "export const pick = row as typeof guards.is\nrun, other = 1\n",
    ]) {
      expect([...readExports(source).names], source).toEqual(["pick"]);
    }
    expect([
      ...readExports("type Guard = typeof guards.is\nexport const other = 1\n").names,
    ]).toEqual(["other"]);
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
    expect(
      exportedLiteralOf('export const on = ["OrderPaid"];\nexport const count = on.', "on"),
    ).toEqual(literal(["OrderPaid"]));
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
