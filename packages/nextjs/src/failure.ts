import { refusalOf } from "@bounda-dev/core/host";

/**
 * What `failure` returns, for `useActionState` to hand to the form.
 */
export interface Failure {
  readonly message: string;
  /**
   * What is wrong with each field of a payload that did not validate, by the field's path joined
   * with dots, as in `address.city`; under `""`, what is wrong with the payload as a whole. Empty
   * for any other refusal.
   */
  readonly errors: Readonly<Record<string, readonly string[] | undefined>>;
  /**
   * The rejection's code when the command's handler rejected it.
   */
  readonly rejected?: string;
}

export interface FailureFunction {
  (error: unknown): Failure;
}

/**
 * Turns what a command is expected to throw into what a Server Action returns, for the form to
 * show: a payload that does not validate, with the messages of each field in `errors`; the
 * command's rejection, with its code in `rejected`; and what else refuses a command, such as an
 * idempotency key reused for another one, a person whose processing is restricted, a tenant frozen
 * or forgotten, or a stream that newer code wrote, with its message alone. Anything else is
 * rethrown, for `error.tsx`, and so is what `redirect()` and `notFound()` throw, so they may be
 * called inside the `try`.
 *
 * @example
 * try {
 *   await bounda.commands.placeOrder({ orderId, product });
 * } catch (error) {
 *   return failure(error);
 * }
 * redirect(`/orders/${orderId}`);
 */
export const failure: FailureFunction = (error) => {
  const refusal = refusalOf(error);
  if (refusal === undefined) throw error;
  const { message, issues, rejected } = refusal;
  // A payload may take any key, `constructor` and `__proto__` among them: a map is safe with them.
  const errors = new Map<string, string[]>();
  for (const issue of issues) {
    const field = issue.path.join(".");
    errors.set(field, [...(errors.get(field) ?? []), issue.message]);
  }
  return {
    message,
    errors: Object.fromEntries(errors),
    ...(rejected === undefined ? {} : { rejected }),
  };
};
