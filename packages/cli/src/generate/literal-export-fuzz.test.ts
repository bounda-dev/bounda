import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { readExports } from "./literal-export.ts";

// The few parts of TypeScript's parser this test reads. TypeScript 7 offers no parser in
// JavaScript, so the reference is the TypeScript 6 that the docs' `astro check` runs on.
interface Node {
  readonly kind: number;
  readonly text?: string;
  readonly name?: Node;
  readonly propertyName?: Node;
  readonly initializer?: Node;
  readonly expression?: Node;
  readonly elements?: readonly Node[];
  readonly modifiers?: readonly Node[];
  readonly declarationList?: { readonly declarations: readonly Node[] };
  readonly exportClause?: Node;
  readonly moduleSpecifier?: Node;
}

interface SourceFile {
  readonly statements: readonly Node[];
  readonly parseDiagnostics: readonly unknown[];
}

interface TypeScript {
  readonly createSourceFile: (
    name: string,
    text: string,
    target: number,
    parents: boolean,
    kind: number,
  ) => SourceFile;
  readonly ScriptTarget: { readonly Latest: number };
  readonly ScriptKind: { readonly TS: number };
  readonly SyntaxKind: Readonly<Record<string, number>>;
}

const ts = createRequire(new URL("../../../../docs/package.json", import.meta.url))(
  "typescript",
) as TypeScript;
const kind = (name: string): number => ts.SyntaxKind[name] as number;

// Statements a module holds, of every kind the reader steps over.
const STATEMENTS: readonly string[] = [
  'import type { Policy } from "./+types/notify-on-order-paid"',
  'import { z } from "zod"',
  'import * as money from "../../lib/money"',
  'import format, { type Options, parse as parseIt } from "./format"',
  'import "./side-effect"',
  "type Row = { readonly id: string; total: number }",
  "type Maybe<T> = T | undefined",
  "type Keys<T> = { [K in keyof T]-?: T[K] extends Function ? never : K }[keyof T]",
  "type Check<T> = T extends string ? 1 : 0",
  "interface Totals { gross: number; net: number }",
  "export interface Line { sku: string; qty: number }",
  "enum Status { Open = 'open', Closed = 'closed' }",
  "declare const process: { env: Record<string, string | undefined> }",
  "namespace Shapes { export type Box = { w: number } }",
  "const EMAIL = /^[^@\\s]+@[^@\\s]+$/",
  "const SLASHES = /\\/+/g",
  "const QUOTE = /['\"`]/",
  "const parts = (s: string) => s.split(/[,;(]/)",
  "const ok = (s: string) => /\\d+/.test(s) && s.length > 3",
  "const half = (total: number) => total / 2",
  "const ratio = (a: number, b: number, c: number) => (a + b) / c / 2",
  "const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length",
  "const cents = (n: number) => Math.round(n * 100) / 100",
  "const isSmall = (n: number): boolean => n < 10",
  "const isBig = (n: number): boolean => n > 100",
  "const between = (n: number) => n > 1 && n < 9",
  "const shift = (n: number) => (n << 2) >> 1",
  "const first = <T,>(xs: readonly T[]): T | undefined => xs[0]",
  "function pick<T extends object, K extends keyof T>(o: T, k: K): T[K] { return o[k] }",
  "function fmt(n: number): string { return n.toFixed(2) }",
  "function log(): void { console.log('x') }",
  "async function load(id: string): Promise<Row | null> { return null }",
  "function* ids(): Generator<number> { yield 1 }",
  "const msg = (id: string, amount: number) => `order \u0024{id} paid \u0024{amount / 100}€`",
  "const nested = (a: string) => `a \u0024{`b \u0024{a} }`} c`",
  "const obj = (x: number) => `\u0024{ { a: x }.a }`",
  "const path = '//not a comment'",
  "const star = '/* not a comment */'",
  'const tick = "`"',
  '// export const on = ["Fake"]',
  '/* export const on = ["Fake"] */',
  '/**\n * @example export const on = ["Fake"]\n */\nconst documented = 1',
  "const config = { retries: 3, delay: '5s' } as const",
  "const shape = { a: 1 } satisfies Record<string, number>",
  "const toRow = (id: string): Row => ({ id, total: 0 })",
  "const maybe = (r?: Row) => r!.id ?? r?.total",
  "class Repo { private rows = new Map<string, Row>(); get(id: string): Row | undefined { return this.rows.get(id) } }",
  "class Svc { async run(): Promise<void> { await Promise.resolve() } static of() { return new Svc() } }",
  "abstract class Base { abstract name(): string }",
  "export const handler = async ({ event }: { event: { type: string } }) => { switch (event.type) { case 'A': { break } default: return } }",
  "export const project = (row: Row | undefined, { event }: { event: { total: number } }) => ({ ...row, total: event.total / 100 })",
  "export default { name: 'x', run() { return 1 } }",
  "if (Math.random() > 2) { throw new Error('never') }",
  "try { JSON.parse('{}') } catch (error) { console.error(error) } finally { }",
  "for (const x of [1, 2]) { if (x > 1) break }",
  "const typed = <const T extends readonly string[]>(xs: T) => xs",
  "const asserted = <string>(<unknown>'x')",
  "const re2 = (s: string) => s.replace(/\\//g, '-').replace(/[\\]]/g, '')",
  "const div = (x: number) => x / 2 / 3",
  "let counter = 0",
  "counter += 1",
  "const fn = function named(a: number) { return a / 2 }",
  "const { a, b: [c] } = { a: 1, b: [2] }",
  "export type { Row as Exported }",
  "export { half as halve }",
  "const label = `\u0024{'x'}` + `y`",
  "const regexAfterParen = (s: string) => (s) ? /x/.test(s) : false",
  "const generic = new Map<string, Array<number>>()",
  "const cmp = (a: number, b: number) => a < b ? -1 : a > b ? 1 : 0",
  "const neg = (n: number) => -n / 2",
  "const mod = (n: number) => n % 2 === 0",
  "export const policy = { delay: '30s' }",
  "const keyed = { default: 1, new: 2, delete: 3, readonly: 4 }",
  "const viaDefault = keyed.default",
  "const viaReadonly = keyed.readonly",
  "const viaVoid = (): void => undefined",
  "const big = 1_000n",
  "const hex = 0xff / 0b11",
  "const dotted = .5 / 1.",
  "label: for (;;) { break label }",
  "const unicodeNäme = 'ü'",
  "const priv = class { #x = 1; has(o: object) { return #x in o } }",
];

const MORE_STATEMENTS: readonly string[] = [
  "@Injectable() class Service { constructor(private readonly repo: Repo) {} }",
  "declare global { interface Window { app: unknown } }",
  'import fs = require("node:fs")',
  "const meta = import.meta.url",
  'const lazy = async () => (await import("./x")).default',
  "const top = await Promise.resolve(1)",
  "function over(a: string): string\nfunction over(a: number): number\nfunction over(a: unknown) { return a }",
  "const opt = (f?: (x: number) => number) => f?.(1)",
  "const objRet = (): { a: number } => ({ a: 1 })",
  "class Acc { get v(): number { return 1 } set v(x: number) { } override toString() { return '' } }",
  "const inPlaceholder = `\u0024{/}/.source}`",
  "const starInString = 'a */ b'",
  "const isStr = (x: unknown): x is string => typeof x === 'string'",
  "function assertStr(x: unknown): asserts x is string { }",
  "type K = keyof typeof keyed",
  "type Ev = `on\u0024{Capitalize<string>}`",
  "declare const tag: unique symbol",
  "type Tup = [name: string, age?: number]",
  "type Inf<T> = T extends Promise<infer U> ? U : T",
  "class Impl implements Totals { gross = 0; net = 0 }",
  "const multi = (\n  a: number,\n  // a comment ) with a paren\n  b: number,\n) => a / b",
  "const gen = <T,>(x: T) => <U,>(y: U) => [x, y] as const",
  "const assertion = <RegExp>/[(]/",
  "function log2(): void { }\n/^[(]x/.test('x')",
  "type O = { a: 1 }\n/^[(]x/.test('x')",
  "do { } while (false)\n/^[(]x/.test('x')",
  "const cast = (x: unknown) => x as Array<string>",
  "const call = first<string>(['a'])",
  "export const project2 = (row: Row) => row.total > 10 ? { ...row, big: true } : row",
  "const thenable = { then: (r: (v: number) => void) => r(1) }",
  "const deep = { a: { b: { c: [1, { d: '}' }] } } }",
  "const qq = (x?: number) => x ?? 0 / 1",
  "const bitwise = (x: number) => ~x & 0xff | 1 ^ 2",
  "export async function* stream(): AsyncGenerator<number> { yield 1 }",
  "export abstract class Shape { abstract area(): number }",
  "export enum Kind { A, B }",
  "export namespace Util { export const x = 1 }",
  "export declare const injected: string",
  "export * as helpers from './helpers'",
];

// Statements that read `on`.
const READS: readonly string[] = [
  "export const handles = (type: string) => on.includes(type)",
  "for (const t of on) { console.log(t) }",
  "const count = on.length",
  "const kind = typeof on",
  "const copy = [...on]",
  "const any = on.some((t) => t === 'x')",
  "const firstOn = on[0]",
  "const viaCast = (x: string) => (on as readonly string[]).includes(x)",
  "const lower = on.map((t) => t.toLowerCase())",
  "type Trigger = (typeof on)[number]",
  "const shadowArrow = (on: string[]) => on.push('x')",
  "function shadowFn(on: string[]) { on.push('x') }",
  "{ const on: string[] = []; on.push('x') }",
  "const same = on === undefined",
  "const joined = on.join(', ')",
  "export const handler = async ({ event }: { event: { type: string } }) => { if (!on.includes(event.type)) return }",
];

// Statements that change `on` after the module declared it.
const CHANGES: readonly string[] = [
  "on.push('X')",
  "(on as string[]).push('X')",
  "on.length = 0",
  "on[0] = 'X'",
  "Object.assign(on, ['X'])",
  "track(on)",
  "const alias = on",
  "on.sort()",
  "for (const t of on) on.pop()",
  "if (Math.random()) on.reverse()",
  "function mutate() { on.splice(0) }",
  "const f2 = () => on.fill('X')",
  "class K2 { m() { on.push('X') } }",
  "export default { on, m() { this.on.push('X') } }",
  "[on[0]] = ['X']",
  "({ a: on[0] } = { a: 'X' })",
  "on[0] += 'X'",
  "delete on[0]",
  "on.copyWithin(0, 1)",
  "const t2 = `\u0024{on.push('X')}`",
  "on.forEach((t, i, all) => all.push(t))",
  "export const hold = { on }",
];

// Statements that make where one ends hard to tell: a `/` first on a line after an operand,
// statements that start with `module`, types left unfinished at a line break, keyword-named
// properties, multi-line declarations, a `<` that opens type parameters or arguments or compares,
// type parameters named `on`, clauses that end a line before what may go on with them.
const AMBIGUOUS_STATEMENTS: readonly string[] = [
  "const ratio4 = total\n  / count",
  "const ratio5 = total\n  / 2 / 3",
  "const ratio6 = total\n  / 2 /\n  3",
  "const ratio7 = (a + b)\n  / (c + d) / 2",
  "function log3(): void {}\n/'/.test('x')",
  "type O2 = { a: 1 }\n/`/.test('x')",
  "type O3 = string\n/\"/.test('x')",
  'import x3 from "./x"\n/[(`\'"]/.test("a")',
  'declare module "x" { export const on: string[] }',
  "declare global { var on2: string[] }",
  'type U =\n  | "x"\n  | "y"',
  "type Fn = (\n  a: string,\n) => void",
  "type G = Array<\n  string\n>",
  "const d2 = keyed.default\nconst d3 = keyed.new",
  "const d4 = (o: { default: number }) => o.default\nconst d5 = 1",
  "type Guard2 = typeof keyed.readonly",
  "const longCall = fmt(\n  1,\n)",
  "const t3 = `line\nbreak \u0024{'x'}`",
  "const t4 = String.raw`\\d+`",
  "const arrow2 = async () => {\n  await Promise.resolve()\n}",
  "export const project3 = (row: Row) =>\n  row",
  "const nonNull = maybeRow!\nconst afterBang = 1",
  "let typed2: Map<string, string[]>\nconst after2 = 1",
  "enum E2 { A = 1 << 2, B = A / 2 }",
  "export const enum CE { A }",
  "const obj2 = {\n  on: ['X'],\n  formerly: ['Y'],\n}",
  "const { on: renamed } = { on: 1 }",
  "class WithOn { on = ['X']; static on = 1 }",
  "function on2(on: string[]) { return on }",
  "const yieldy = function* () { yield /x/ }",
  "const tpl = (s: TemplateStringsArray) => s\nconst tagged = tpl`a\u0024{1}b`",
  "const unicodeÉvénement = '日本'",
  "const emoji = '😀' /* 😀 */",
  "const cmt = 1 // export const on = ['Fake']",
  "const div2 = 10 /* / */ / 2",
  "const reInClass = /[/]/",
  "const reEsc = /\\/'/",
  "if (x) /'/.test('a')",
  "while (false) /`/.test('a')",
  "const neg1 = <T extends -1, U = T>(x: T): U => x as never",
  "const neg2 = <T extends -1n>(x: T) => x",
  "const neg3 = <T extends 1 | -1, U extends -2 = -2>(x: T, y: U) => [x, y]",
  "const neg4 = <\n  T extends -1,\n  U = T,\n>(x: T): U => x as never",
  "const cond1 = <T, U = T extends string ? 1 : 2>(x: T): U => x as never",
  "const cond2 = f<string extends number ? 1 : 2, 3>(x)",
  "const cond3 = f<-1, 2>(x)",
  "const asyncGen = async <T, U = T>(x: T): Promise<U> => x as never",
  "const asyncGen2 = async <T,>(x: T) => x",
  "const asyncGen3 = async <T, U = T>(x: T) => x",
  "const asyncCmp = async < b, w5 = c > (d)",
  "const asyncCall = async < b > (d), w6 = 1",
  "const lt1 = n < -1",
  "const lt2 = a < b, gt2 = c > (d)",
  "const lt3 = (a < -b) > (c)",
  "const lt4 = a < -1 > (c)",
  "const ann: Map<-1, string> = new Map()",
  "const sat = [1] satisfies Array<-1 | 1>",
  "const asNeg = 1 as -1 | 1",
  "const asCall = x as Fn\n;(globalThis as any).y = 1",
  "const total4 = sum\n/ count / [1][0]",
  "const total5 = sum\n/ count / // per item\n2",
  "const total6 = sum\n/ count /* note */ / 2",
  "type R5 = string\n/`/ .test('x')",
  "type R6 = string\n/`/[Symbol.match]('x')",
  "type R7 = string\n/`/ // a comment",
  'import y5 from "./y"\n/\'/ .test("a")',
  "void {}\n/'/ .test('x')",
  "const [firstOn = 1] = []",
  "const { a5 = on5 } = { a5: 1 }",
  "const on5 = 1",
  "export const { x5 } = { x5: 1 }",
  "const tagged5 = String.raw`a`\n`b`.length",
  "const arr5 = [1] as const\n[2].forEach((n) => n)",
  "const arr6 = [1] as const\n(globalThis as any).z = 1",
  "const arr7 = [1] satisfies number[]\n`t`.length",
  "const arr8 = [1] as const\n+1",
  "const arr9 = [1] as const\n- 1",
  "const typeOn1 = <T extends -1, on = T>(x: T): on => x as never",
  "export const typeOn2 = <T extends -1, on = T>(x: T): on => x as never",
  "const typeOn3 = async <T, on = T>(x: T): Promise<on> => x as never",
  "const typeOn4 = f<-1, on>(x)",
  "export const typeOn5 = <\n  T extends -1,\n  on = T,\n>(x: T): on => x as never",
];

// What `on` is declared as.
const LITERALS: readonly string[] = [
  '["OrderPaid"]',
  '["OrderPaid", "OrderPlaced"]',
  '"OrderPaid"',
  '["OrderPaid"] as const',
  '["OrderPaid", "OrderPlaced"] as const satisfies readonly string[]',
  "[`OrderPaid`]",
  "['OrderPaid',]",
  '[\n  // the first\n  "OrderPaid", /* then */\n  "OrderPlaced",\n]',
  '(["OrderPaid"])',
  '<const>["OrderPaid"]',
  '["OrderPaid"] as readonly string[]',
  '["OrderPaid"] as Array<string>',
  '["OrderPaid"] satisfies ReadonlyArray<\n  string\n>',
  '["OrderPaid", "OrderPlaced"] as const satisfies readonly ("OrderPaid" | "OrderPlaced")[]',
  '"OrderPaid" as const',
  '["Pedido€", "注文"]',
  '["OrderPaid"] as const satisfies readonly Trigger[] // trailing comment',
  '["OrderPaid"] as Array<-1 | string>',
  '["OrderPaid"] satisfies Record<number, string> | Array<-1 | string>',
  // Ends a line before what may or may not go on with it.
  '["OrderPaid"] as const\n[1, 2].forEach((n) => n)',
  '["OrderPaid"] satisfies string[]\n(globalThis as any).x = 1',
  '["OrderPaid"] as const\n`x`.length',
  '["OrderPaid"] as const // c\n[1].map((n) => n)',
  '["OrderPaid"] as readonly string[]\n+1',
];

// How the module declares `on`.
const DECLARATIONS: readonly ((literal: string) => readonly string[])[] = [
  (literal) => [`export const on = ${literal}`],
  (literal) => [`export const on: readonly string[] = ${literal}`],
  (literal) => [`export const on: Array<"OrderPaid" | "OrderPlaced"> | string = ${literal}`],
  (literal) => [`const on = ${literal}`, "export { on }"],
  (literal) => [`const triggers = ${literal}`, "export { triggers as on }"],
  (literal) => ["export {\n  on,\n}", `const on = ${literal}`],
];

// mulberry32: deterministic, and sound past 2^53 draws.
const randomOf = (seed: number) => {
  let state = seed;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

type Truth =
  | { readonly kind: "absent" }
  | { readonly kind: "other" }
  | { readonly kind: "literal"; readonly value: string | readonly string[] };

const WRAPPERS = [
  "ParenthesizedExpression",
  "AsExpression",
  "SatisfiesExpression",
  "TypeAssertionExpression",
].map(kind);
const STRINGS = ["StringLiteral", "NoSubstitutionTemplateLiteral"].map(kind);

const unwrap = (node: Node | undefined): Node | undefined =>
  node !== undefined && WRAPPERS.includes(node.kind) ? unwrap(node.expression) : node;

const stringOf = (node: Node | undefined): string | null =>
  node !== undefined && STRINGS.includes(node.kind) ? (node.text ?? null) : null;

const literalOf = (initializer: Node | undefined): string | readonly string[] | null => {
  const inner = unwrap(initializer);
  if (inner?.kind === kind("ArrayLiteralExpression")) {
    const values = (inner.elements ?? []).map(stringOf);
    return values.every((value) => value !== null) ? (values as readonly string[]) : null;
  }
  return stringOf(inner);
};

// What the module declares as its `on`, as TypeScript parses it; `null` for a module it refuses.
const truthOf = (source: string): Truth | null => {
  const file = ts.createSourceFile("m.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (file.parseDiagnostics.length > 0) return null;
  const locals = new Map<string, Node | undefined>();
  let local: string | null = null;
  for (const statement of file.statements) {
    if (statement.kind === kind("VariableStatement")) {
      const exported = (statement.modifiers ?? []).some(
        (modifier) => modifier.kind === kind("ExportKeyword"),
      );
      for (const declaration of statement.declarationList?.declarations ?? []) {
        if (declaration.name?.kind !== kind("Identifier")) continue;
        const name = declaration.name.text as string;
        locals.set(name, declaration.initializer);
        if (exported && name === "on") local = "on";
      }
    }
    const listed = statement.exportClause;
    if (
      statement.kind === kind("ExportDeclaration") &&
      listed?.kind === kind("NamedExports") &&
      statement.moduleSpecifier === undefined
    ) {
      for (const element of listed.elements ?? []) {
        if (element.name?.text === "on")
          local = (element.propertyName ?? element.name).text ?? null;
      }
    }
  }
  if (local === null) return { kind: "absent" };
  const value = literalOf(locals.get(local));
  return value === null ? { kind: "other" } : { kind: "literal", value };
};

const STYLES = ["semi", "bare", "crlf", "bom-bare"] as const;

const render = (statements: readonly string[], style: (typeof STYLES)[number]): string => {
  const ended = statements.map((statement) => {
    if (style === "semi") {
      return statement.startsWith("//") || statement.startsWith("/*") ? statement : `${statement};`;
    }
    return /^[([`+\-/]/.test(statement) ? `;${statement}` : statement;
  });
  const text = `${ended.join("\n")}\n`;
  if (style === "crlf") return text.replaceAll("\n", "\r\n");
  return style === "bom-bare" ? `\uFEFF${text}` : text;
};

type Mode = "plain" | "reads" | "changes";

// Modules of a few statements from the pools, the declaration of `on` among them, in any style:
// those TypeScript parses, with the reader's reading of each beside TypeScript's.
const disagreementsOf = (mode: Mode, seed: number, rounds: number) => {
  const next = randomOf(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const pool = [...STATEMENTS, ...MORE_STATEMENTS, ...AMBIGUOUS_STATEMENTS];
  const disagreements: string[] = [];
  let compared = 0;
  for (let round = 0; round < rounds; round += 1) {
    const statements = Array.from({ length: 1 + Math.floor(next() * 7) }, () => pick(pool));
    if (mode !== "plain" || next() < 0.75) {
      for (const part of pick(DECLARATIONS)(pick(LITERALS))) {
        statements.splice(Math.floor(next() * (statements.length + 1)), 0, part);
      }
    }
    if (mode !== "plain") {
      const statement = pick(mode === "reads" ? READS : CHANGES);
      statements.splice(Math.floor(next() * (statements.length + 1)), 0, statement);
    }
    const source = render(statements, pick(STYLES));
    const truth = truthOf(source);
    if (truth === null) continue;
    compared += 1;
    const read = readExports(source).literalOf("on");
    const agree =
      truth.kind === "absent"
        ? read.kind === "absent"
        : truth.kind === "other"
          ? read.kind === "computed"
          : read.kind === "literal" && JSON.stringify(read.value) === JSON.stringify(truth.value);
    if (!agree) disagreements.push(`${JSON.stringify({ truth, read })}\n${source}`);
  }
  return { compared, disagreements };
};

const ROUNDS = 10_000;

describe("readExports against TypeScript's parser", () => {
  // The reader reads the declaration alone: what the module does with it after is the start's to
  // hold it to, so every mode reads the declaration as TypeScript does.
  for (const [mode, seed] of [
    ["plain", 20261207],
    ["reads", 20261208],
    ["changes", 20261209],
  ] as const) {
    it(`reads the declaration of on as TypeScript does, among statements that ${mode === "plain" ? "leave it alone" : mode === "reads" ? "read it" : "change it"}`, () => {
      const { compared, disagreements } = disagreementsOf(mode, seed, ROUNDS);
      expect(compared).toBeGreaterThan(ROUNDS / 4);
      expect(disagreements.slice(0, 5)).toEqual([]);
    });
  }
});
