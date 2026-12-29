import { errorFields } from "@bounda-dev/core";
import { runtimeText } from "@bounda-dev/core/adapter";
import type { ErrorText } from "@bounda-dev/core/config";
import { refusalOf } from "@bounda-dev/core/host";

const LEFT_OUT = "Its message may quote personal data: BOUNDA_ERROR_TEXT=include shows it";

// Where a line of a stack says the call is: `(file:1:2)`, `(<anonymous>)`, `(index 0)`.
const FRAME = /^\s+at .*(?::\d+:\d+\)?|\((?:<anonymous>|native|index \d+)\))$/;

const framesOf = ({ message, stack }: Error): readonly string[] => {
  if (typeof stack !== "string") return [];
  const start = stack.indexOf(message);
  // A message may have lines that look like a frame's: only what follows it is read, or, when it
  // was changed since the stack was written, only the frames nothing else comes after.
  if (start !== -1) {
    return stack
      .slice(start + message.length)
      .split("\n")
      .filter((line) => FRAME.test(line));
  }
  const lines = stack.trimEnd().split("\n");
  return lines.slice(lines.findLastIndex((line) => !FRAME.test(line)) + 1);
};

// What a class sets by itself, or a copy leaves out.
const STANDARD: ReadonlySet<string> = new Set(["message", "stack", "name", "cause"]);

const define = (error: Error, key: string, value: unknown, enumerable: boolean): void => {
  Object.defineProperty(error, key, { value, enumerable, configurable: true, writable: true });
};

// By its `digest` Next.js knows what `redirect()` throws, and the browser an error of the app's.
const identify = (error: Error, thrown: object): void => {
  for (const key of ["code", "digest"]) {
    const value: unknown = Reflect.get(thrown, key);
    if (typeof value === "string" || typeof value === "number") define(error, key, value, true);
  }
};

// Another error of the same class and code, that says where it happened and has no `cause`.
const copyOf = (error: Error, message: string, keeps: (value: unknown) => boolean): Error => {
  const copy = new Error(message);
  Object.setPrototypeOf(copy, Object.getPrototypeOf(error));
  define(copy, "name", error.name, false);
  const header = `${errorFields({ error }).errorName}: ${message}`;
  define(copy, "stack", [header, ...framesOf(error)].join("\n"), false);
  identify(copy, error);
  for (const [key, value] of Object.entries(error)) {
    if (!STANDARD.has(key) && keeps(value)) define(copy, key, value, true);
  }
  return copy;
};

export interface WithoutTextFunction {
  (thrown: unknown, errorText: ErrorText): unknown;
}

/**
 * What to throw in place of what a call to the app threw, for Next.js logs the message, the stack
 * and every field of what reaches it: with `"omit"`, an error of the same class with the `code` and
 * the lines of the stack, and none of its text. A refusal, whose message is for the caller, loses
 * its `cause` alone. An error Bounda words from names and ids keeps its message and its fields.
 */
export const withoutText: WithoutTextFunction = (thrown, errorText) => {
  if (errorText === "include") return thrown;
  if (!(thrown instanceof Error)) {
    const error = new Error(LEFT_OUT);
    define(error, "stack", `Error: ${LEFT_OUT}`, false);
    if (typeof thrown === "object" && thrown !== null) identify(error, thrown);
    return error;
  }
  if (refusalOf(thrown) !== undefined) {
    return thrown.cause === undefined ? thrown : copyOf(thrown, thrown.message, () => true);
  }
  const { errorMessage } = errorFields({ error: thrown });
  if (errorMessage === undefined) return copyOf(thrown, LEFT_OUT, () => false);
  return runtimeText(
    copyOf(thrown, errorMessage, (value) => value === null || typeof value !== "object"),
  );
};

export interface PartsWithoutTextFunction {
  <Part>(parts: AsyncIterable<Part>, errorText: ErrorText): AsyncIterable<Part>;
}

/**
 * The same parts, a failure to read one thrown by `withoutText`. Stopping early stops them.
 */
export const partsWithoutText: PartsWithoutTextFunction = <Part>(
  parts: AsyncIterable<Part>,
  errorText: ErrorText,
): AsyncIterable<Part> => ({
  [Symbol.asyncIterator]: () => {
    const iterator = parts[Symbol.asyncIterator]();
    const read = async <Result>(reading: () => Promise<Result>): Promise<Result> => {
      try {
        return await reading();
      } catch (error) {
        throw withoutText(error, errorText);
      }
    };
    return {
      next: () => read(() => iterator.next()),
      return: (value?: unknown) =>
        read(async () => (await iterator.return?.(value)) ?? { done: true, value }),
    };
  },
});
