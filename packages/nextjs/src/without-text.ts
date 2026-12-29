import { errorFields } from "@bounda-dev/core";
import { runtimeText } from "@bounda-dev/core/adapter";
import type { ErrorText } from "@bounda-dev/core/config";
import { refusalOf } from "@bounda-dev/core/host";

const LEFT_OUT = "Its message may quote personal data: BOUNDA_ERROR_TEXT=include shows it";

// Where a line of a stack says the call is: `(file:1:2)`, `(<anonymous>)`, `(index 0)`.
const FRAME = /^\s+at .*(?::\d+:\d+\)?|\((?:<anonymous>|native|index \d+)\))$/;

// A message may have lines that look like a frame's.
const framesOf = ({ message, stack }: Error): readonly string[] => {
  if (typeof stack !== "string") return [];
  const start = stack.indexOf(message);
  return (start === -1 ? stack : stack.slice(start + message.length))
    .split("\n")
    .filter((line) => FRAME.test(line));
};

const ownText: ReadonlySet<string> = new Set(["message", "stack", "name", "cause"]);

export interface WithoutTextFunction {
  (thrown: unknown, errorText: ErrorText): unknown;
}

/**
 * What to throw in place of what a call to the app threw, for Next.js logs the message, the stack
 * and every field of what reaches it: with `"omit"`, an error of the same class with the `code` and
 * the lines of the stack, and none of its text. A refusal, whose message is for the caller, is
 * itself. An error Bounda words from names and ids keeps its message and its fields.
 */
export const withoutText: WithoutTextFunction = (thrown, errorText) => {
  if (errorText === "include" || refusalOf(thrown) !== undefined) return thrown;
  const { errorName, errorMessage } = errorFields({ error: thrown });
  const message = errorMessage ?? LEFT_OUT;
  const bare = new Error(message);
  const define = (key: string, value: unknown, enumerable: boolean): void => {
    Object.defineProperty(bare, key, { value, enumerable, configurable: true, writable: true });
  };
  if (typeof thrown === "object" && thrown !== null) {
    // By its `digest` Next.js knows what `redirect()` throws, and the browser an error of the app's.
    for (const key of ["code", "digest"]) {
      const value: unknown = Reflect.get(thrown, key);
      if (typeof value === "string" || typeof value === "number") define(key, value, true);
    }
  }
  if (!(thrown instanceof Error)) {
    define("stack", `Error: ${message}`, false);
    return bare;
  }
  Object.setPrototypeOf(bare, Object.getPrototypeOf(thrown));
  define("name", thrown.name, false);
  define("stack", [`${errorName}: ${message}`, ...framesOf(thrown)].join("\n"), false);
  if (errorMessage === undefined) return bare;
  for (const [key, value] of Object.entries(thrown)) {
    if (!ownText.has(key) && (value === null || typeof value !== "object"))
      define(key, value, true);
  }
  return runtimeText(bare);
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
