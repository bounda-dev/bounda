const readers = new WeakMap<object, () => void>();

export interface WatchedDoubleFunction {
  <Double extends object>(double: Double, onRead: () => void): Double;
}

/**
 * Has `onRead` told each time a handler reads the port `double` is given to, called or not.
 */
export const watchedDouble: WatchedDoubleFunction = (double, onRead) => {
  readers.set(double, onRead);
  return double;
};

export interface OnReadOfFunction {
  (double: unknown): (() => void) | undefined;
}

export const onReadOf: OnReadOfFunction = (double) =>
  (typeof double === "object" && double !== null) || typeof double === "function"
    ? readers.get(double)
    : undefined;
