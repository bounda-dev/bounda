import { describe, expect, it } from "vitest";
import { exportedLiteralOf } from "./literal-export.ts";

const literal = (value: string | readonly string[]) => ({ kind: "literal", value });
const COMPUTED = { kind: "computed" };
const ABSENT = { kind: "absent" };

describe("exportedLiteralOf", () => {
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
      'export { on } from "./triggers";',
      "const triggers = make();\nexport { triggers as on };",
      "export { triggers as on };",
    ]) {
      expect(exportedLiteralOf(source, "on"), source).toEqual(COMPUTED);
    }
  });
});
