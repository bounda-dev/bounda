// Registered, as the testing entry and the app may load this module apart.
const STANDS_IN: unique symbol = Symbol.for("bounda.stand-in") as never;

/**
 * A test's double standing in for the implementation `Name` of the port `Port`, as `standInFor`
 * builds one.
 */
export interface StandIn<Name extends string = string, Port = unknown> {
  readonly [STANDS_IN]: { readonly implementation: Name; readonly port: Port };
}

/**
 * What a test gives a port that sends personal data for its doubles to be somebody's: one stand-in,
 * or one for each of several implementations, the first the one the app sends through.
 */
export type StandIns<Name extends string = string, Port = unknown> =
  | StandIn<Name, Port>
  | readonly [StandIn<Name, Port>, ...StandIn<Name, Port>[]];

export interface StandInForFunction {
  <const Name extends string, Port>(implementation: Name, port: Port): StandIn<Name, Port>;
}

/**
 * A double that stands in for one implementation of a port that sends personal data, by its file
 * name: `createTestApp({ ports: { customer: { mailer: standInFor("mailchimp", double) } } })`.
 * What the port sends is recorded as disclosed to the recipient that implementation declares, which
 * is told of a forgetting through the double; a double on its own stands for no one, so what it is
 * sent is recorded as nobody's. A list of stand-ins gives a double to each of several
 * implementations, as a person whose data went through an earlier one needs to be told: the app
 * sends through the first.
 */
export const standInFor: StandInForFunction = (implementation, port) => ({
  [STANDS_IN]: { implementation, port },
});

export interface StandInsOfFunction {
  (value: unknown): readonly StandIn[typeof STANDS_IN][];
}

const isStandIn = (value: unknown): value is StandIn =>
  typeof value === "object" && value !== null && Object.hasOwn(value, STANDS_IN);

// The stand-ins a test gave a port, in order: none for a double of its own or a file name.
export const standInsOf: StandInsOfFunction = (value) =>
  (Array.isArray(value) ? value : [value]).filter(isStandIn).map((standIn) => standIn[STANDS_IN]);
