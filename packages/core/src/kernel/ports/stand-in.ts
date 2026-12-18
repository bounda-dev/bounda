// Registered, as the testing entry and the app may load this module apart.
const STANDS_IN: unique symbol = Symbol.for("bounda.stand-in") as never;

/**
 * A test's double standing in for the implementation `Name` of the port `Port`, as `standInFor`
 * builds one.
 */
export interface StandIn<Name extends string = string, Port = unknown> {
  readonly [STANDS_IN]: { readonly implementation: Name; readonly port: Port };
}

export interface StandInForFunction {
  <const Name extends string, Port>(implementation: Name, port: Port): StandIn<Name, Port>;
}

/**
 * A double that stands in for one implementation of a port that sends personal data, by its file
 * name: `createTestApp({ ports: { customer: { mailer: standInFor("mailchimp", double) } } })`.
 * What the port sends is recorded as disclosed to the recipient that implementation declares, which
 * is told of a forgetting through the double; a double on its own stands for no one, so what it is
 * sent is recorded as nobody's.
 */
export const standInFor: StandInForFunction = (implementation, port) => ({
  [STANDS_IN]: { implementation, port },
});

export interface StandInOfFunction {
  (value: unknown): { readonly implementation: string; readonly port: unknown } | undefined;
}

export const standInOf: StandInOfFunction = (value) =>
  typeof value === "object" && value !== null && Object.hasOwn(value, STANDS_IN)
    ? (value as StandIn)[STANDS_IN]
    : undefined;
