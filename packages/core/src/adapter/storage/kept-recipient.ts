// How a store keeps what one law says of a recipient.
export interface KeptRecipient<Said> {
  // Its fields and no other, in one order whatever order it was built in.
  readonly told: (said: Said) => Said;
  // What was kept, as parsed back: `null` when it is not what the law says of a recipient.
  readonly read: (said: object) => Said | null;
}

export const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);
