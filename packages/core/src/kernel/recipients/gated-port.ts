export interface GatedPortFunction {
  /**
   * The port with every call into it, its own or a method's however deep in it, made once `gate`
   * let it through: a call `gate` rejects never reaches the port. Nothing can be written to it. A
   * built-in object in it, as a `Date`, does not work: the compiler refuses one in a port that sends
   * personal data.
   */
  (port: unknown, gate: () => Promise<void>): unknown;
}

type Callable = (...args: unknown[]) => unknown;

const isObject = (value: unknown): value is object =>
  typeof value === "function" || (typeof value === "object" && value !== null);

const LANGUAGE: readonly object[] = [Object.prototype, Function.prototype, Array.prototype];

// `bind`, `toString` or `map`, which act on whatever they are called on: here, on what is gated.
const isOfLanguage = (property: PropertyKey, value: object): boolean =>
  LANGUAGE.some(
    (prototype) => Object.getOwnPropertyDescriptor(prototype, property)?.value === value,
  );

const shadowOf = (target: object): object => {
  if (typeof target === "function") return () => undefined;
  return Array.isArray(target) ? [] : {};
};

const gatedAt = (
  target: object,
  holder: { readonly held: object } | undefined,
  gate: () => Promise<void>,
): object => {
  const gatedOf = new Map<PropertyKey, { readonly value: object; readonly gated: object }>();
  const read = (property: PropertyKey): unknown => {
    const value: unknown = Reflect.get(target, property, target);
    if (!isObject(value) || isOfLanguage(property, value)) return value;
    const known = gatedOf.get(property);
    if (known?.value === value) return known.gated;
    const gated = gatedAt(value, { held: target }, gate);
    gatedOf.set(property, { value, gated });
    return gated;
  };
  // Over a shadow, since a proxy of the port itself may only answer a frozen property as it is.
  return new Proxy(shadowOf(target), {
    apply: async (_, self, args: unknown[]) => {
      await gate();
      return Reflect.apply(target as Callable, holder === undefined ? self : holder.held, args);
    },
    get: (_, property) => read(property),
    // Every run shares the port, and what a handler reads of it holds the gate of its own run.
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    has: (_, property) => Reflect.has(target, property),
    ownKeys: () => Reflect.ownKeys(target),
    getPrototypeOf: () => Reflect.getPrototypeOf(target),
    getOwnPropertyDescriptor: (shadow, property) => {
      const own = Reflect.getOwnPropertyDescriptor(target, property);
      if (own === undefined) return undefined;
      return {
        value: read(property),
        writable: true,
        enumerable: own.enumerable === true,
        // The shadow's own say, as for the length of an array: a proxy may not contradict it.
        configurable: Reflect.getOwnPropertyDescriptor(shadow, property)?.configurable ?? true,
      };
    },
  });
};

export const gatedPort: GatedPortFunction = (port, gate) =>
  isObject(port) ? gatedAt(port, undefined, gate) : port;
