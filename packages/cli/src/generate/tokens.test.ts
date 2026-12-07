import { describe, expect, it } from "vitest";
import { type Token, tokenize } from "./tokens.ts";

const read = (source: string) => tokenize(source).map(({ kind, text }) => `${kind} ${text}`);

describe("tokenize", () => {
  it("reads each kind of token, past a hashbang, white space and comments", () => {
    expect(tokenize("")).toStrictEqual([]);
    expect(read('#!/usr/bin/env node\nconst on = [`a`, "b", 1, /c/g]; // d\n')).toEqual([
      "name const",
      "name on",
      "punctuator =",
      "punctuator [",
      "template `a`",
      "punctuator ,",
      'string "b"',
      "punctuator ,",
      "number 1",
      "punctuator ,",
      "regex /c/g",
      "punctuator ]",
      "punctuator ;",
    ]);
  });

  it("marks a token that a line break comes before", () => {
    expect(tokenize("a /* \n */ b\nc d").map(({ newline }) => newline)).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(tokenize("#!/usr/bin/env node\na").map(({ newline }) => newline)).toEqual([true]);
  });

  it("gives the value of a string or template literal only when it is its text between the quotes", () => {
    const values = (source: string) => tokenize(source).map(({ value }) => value);
    expect(values('"a" \'b\' `c` `$5 {d}e{f}` "" ``')).toEqual([
      "a",
      "b",
      "c",
      "$5 {d}e{f}",
      "",
      "",
    ]);
    const open = ["$", "{"].join("");
    expect(values(`"a\\"b" \`c${open}d}e\` \`f\\\`g\` name 1`)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(values("`a\r\nb` `a\r` 1")).toEqual([null, null, null]);
    for (const source of ['"OrderPaid', "'OrderPaid", '"', "`OrderPaid", "`"]) {
      expect(tokenize(source), source).toStrictEqual([
        {
          kind: source.startsWith("`") ? "template" : "string",
          text: source,
          value: null,
          newline: false,
          placeholders: [],
        },
      ]);
    }
  });

  it("reads a / after an operand as a division", () => {
    for (const operand of [
      "total",
      "1",
      '"a"',
      "`a`",
      "/a/",
      "(a)",
      "a[0]",
      "a++",
      "a = {}",
      "a ? {} : {}",
      "<T>{}",
      "a as Cents<2>",
      "a as Array<Array<number>>",
    ]) {
      expect(read(`${operand} / 2 / 3`).slice(-4), operand).toEqual([
        "punctuator /",
        "number 2",
        "punctuator /",
        "number 3",
      ]);
    }
  });

  it("reads a / anywhere else as a regular expression", () => {
    expect(read("/[(]/.test(note)")[0]).toBe("regex /[(]/");
    expect(read("a = /[(]/")[2]).toBe("regex /[(]/");
    for (const word of ["return", "typeof", "in", "of", "case", "await", "yield", "default"]) {
      expect(read(`${word} /[(]/`), word).toEqual([`name ${word}`, "regex /[(]/"]);
    }
    expect(read("row.return / 2 / 3")).toEqual([
      "name row",
      "punctuator .",
      "name return",
      "punctuator /",
      "number 2",
      "punctuator /",
      "number 3",
    ]);
  });

  it("reads a / after a block's } or a type assertion's > as a regular expression", () => {
    for (const source of [
      "{}\n/[(]/",
      "a;{}\n/[(]/",
      "{{}\n/[(]/}",
      "{}{}\n/[(]/",
      "if (a) {}\n/[(]/",
      "if (a) {} else {}\n/[(]/",
      "() => {}\n/[(]/",
      "function f() {}\n/[(]/",
      "class A<T> {}\n/[(]/",
      "a = <RegExp>/[(]/",
      "a = <Array<RegExp>>/[(]/",
      "a < b; a = <RegExp>/[(]/",
    ]) {
      expect(read(source), source).toContain("regex /[(]/");
    }
  });

  it("reads a / first on its line as a regular expression wherever one closes on that line", () => {
    const pattern = "/[(`'\"]/";
    for (const before of [
      "function log(): void {}",
      "class A { m(): void {} }",
      "type Row = { id: string }",
      "switch (kind) { case 1: {}",
      'import x from "./x"',
      'export * from "./x"',
      "type Row = string",
      "let rows: string[]",
      "total",
    ]) {
      const source = `${before}\n${pattern}.test(a)`;
      expect(read(source), source).toContain(`regex ${pattern}`);
    }
    expect(read("total\n/ count\n/ 2")).toEqual([
      "name total",
      "punctuator /",
      "name count",
      "punctuator /",
      "number 2",
    ]);
  });

  it("reads a parenthesized head as a statement's only after if, while or for", () => {
    expect(read("(a) / 2")[3]).toBe("punctuator /");
    expect(read("await (a) / 2")[4]).toBe("punctuator /");
    expect(read("if (a) /[(]/")[4]).toBe("regex /[(]/");
    expect(read("for await (a of b) /[(]/")[7]).toBe("regex /[(]/");
  });

  it("keeps the tokens of each of a template's placeholders apart, a nested template keeping its own", () => {
    const open = ["$", "{"].join("");
    const texts = (tokens: readonly Token[]): readonly unknown[] =>
      tokens.map(({ text, placeholders }) =>
        placeholders.length === 0 ? text : [text, placeholders.map(texts)],
      );
    const nested = `\`c${open}d}\``;
    const template = `\`a${open}b + ${nested}}e${open}f}\``;
    expect(texts(tokenize(`${template} + g`))).toEqual([
      [template, [["b", "+", [nested, [["d"]]]], ["f"]]],
      "+",
      "g",
    ]);
    expect(texts(tokenize(`\`a${open}b`))).toEqual([[`\`a${open}b`, [["b"]]]]);
  });

  it("reads a template whole, the code of its placeholders included", () => {
    const placeholder = ["$", "{"].join("");
    for (const template of [
      `\`${placeholder}{ a: 1 }.a}\``,
      `\`${placeholder}rows.map(({ name }) => \`\\\`${placeholder}name}\\\`\`).join(", ")}\``,
      `\`Price: $${placeholder}amount}\``,
      `\`${placeholder}"\`"}\``,
    ]) {
      expect(read(`${template} + 1`), template).toEqual([
        `template ${template}`,
        "punctuator +",
        "number 1",
      ]);
    }
  });
});
