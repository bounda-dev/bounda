import type {
  CommandPayloadArgs,
  CommandUpcast,
  CommandUpcastContext,
  CommandUpcasts,
  CommandUpcastsCheck,
  PayloadInputOf,
  PayloadOf,
  Registry,
} from "@bounda-dev/core";
import { describe, expectTypeOf, it } from "vitest";
import type { ChainCheck, CommandUpcastsModule, UpcastsError } from "../src/modules/upcast.ts";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";
import type { Command as PayOrder } from "./fixtures/order-app/app/domain/order/commands/+types/pay-order.ts";
import type * as payOrderUpcasts from "./fixtures/order-app/app/domain/order/commands/pay-order.upcast.ts";
import { upcasts } from "./fixtures/order-app/app/domain/order/commands/pay-order.upcast.ts";

type PayOrderModule = typeof import("./fixtures/order-app/app/domain/order/commands/pay-order.ts");

interface Current {
  readonly orderId: string;
  readonly total: number;
}
interface Mid {
  readonly total: number;
}

const v1 = (payload: { readonly amount: number }): Mid => ({ total: payload.amount });
const v2 = (payload: Mid, context: CommandUpcastContext): Current => ({
  orderId: context.aggregateId,
  total: payload.total,
});

describe("Command.Upcasts", () => {
  it("accepts a chain whose last step returns the payload the command takes now", () => {
    expectTypeOf(upcasts).toMatchTypeOf<PayOrder.Upcasts>();
    const two = [
      (payload: { readonly amount: number }) => ({
        method: "card" as const,
        amount: payload.amount,
      }),
      (payload: { readonly method: "card"; readonly amount: number }, context) => ({
        orderId: context.aggregateId,
        method: payload.method,
        reference: `${context.type}:${context.timestamp}:${payload.amount}`,
      }),
    ] satisfies PayOrder.Upcasts;
    void two;
  });

  it("refuses a last step that does not produce the current payload, and an empty chain", () => {
    const dropsReference = (payload: { readonly orderId: string }) => ({
      orderId: payload.orderId,
      method: "card" as const,
    });
    // @ts-expect-error the last upcast must return today's payload
    const wrong = [dropsReference] satisfies PayOrder.Upcasts;
    void wrong;
    // @ts-expect-error at least one upcast; a command that never changed has no upcast module
    const none = [] satisfies PayOrder.Upcasts;
    void none;
  });

  it("is the generic the +types file specialises, ending at the payload as its caller gives it", () => {
    expectTypeOf<PayOrder.Upcasts>().toEqualTypeOf<
      CommandUpcasts<PayloadInputOf<PayOrderModule>>
    >();
    // A field with a default is optional where the chain ends: a scheduled command stores what its
    // caller gave, which the schema parses when it runs.
    const defaulted = ({ z }: CommandPayloadArgs) =>
      z.object({ total: z.number(), count: z.number().default(1) });
    type Defaulted = { readonly payload: typeof defaulted };
    const asGiven = [(payload: Mid) => ({ total: payload.total })] satisfies CommandUpcasts<
      PayloadInputOf<Defaulted>
    >;
    // @ts-expect-error the schema's output holds `count`, which its input defaults
    const asParsed = [(payload: Mid) => ({ total: payload.total })] satisfies CommandUpcasts<
      PayloadOf<Defaulted>
    >;
    void [asGiven, asParsed];
  });

  it("gives each step a read-only context of the stored command: its stored name, aggregate and time, without a stream version", () => {
    expectTypeOf<
      Parameters<CommandUpcast<unknown, unknown>>[1]
    >().toEqualTypeOf<CommandUpcastContext>();
    expectTypeOf<CommandUpcastContext>().toEqualTypeOf<{
      readonly type: string;
      readonly aggregateId: string;
      readonly timestamp: string;
    }>();
  });
});

describe("CommandUpcastsCheck", () => {
  it("accepts the generated line on the real module, and one- and two-link chains", () => {
    expectTypeOf<
      CommandUpcastsCheck<PayloadInputOf<PayOrderModule>, typeof payOrderUpcasts>
    >().toEqualTypeOf<typeof payOrderUpcasts>();
    const two = { upcasts: [v1, v2] as const };
    expectTypeOf<CommandUpcastsCheck<Current, typeof two>>().toEqualTypeOf<typeof two>();
  });

  it("refuses a link that asks for an event's context, in words about commands", () => {
    const versioned = (payload: Mid, context: { readonly version: number }): Current => ({
      orderId: String(context.version),
      total: payload.total,
    });
    const asks = { upcasts: [v1, versioned] as const };
    // @ts-expect-error a command's upcast is given no stream version
    type Asks = CommandUpcastsCheck<Current, typeof asks>;
    expectTypeOf<ChainCheck<typeof asks.upcasts, Current, "command">>().toEqualTypeOf<
      UpcastsError<"upcasts[1] asks for more than an upcast is given: the payload and a CommandUpcastContext">
    >();
    expectTypeOf<Asks>().not.toBeAny();
  });

  it("names the command, not an event, in what it refuses", () => {
    const wrong = { upcasts: [v1] as const };
    // @ts-expect-error `Mid` lacks `orderId`
    type Wrong = CommandUpcastsCheck<Current, typeof wrong>;
    expectTypeOf<ChainCheck<typeof wrong.upcasts, Current, "command">>().toEqualTypeOf<
      UpcastsError<"the last upcast does not return the command's current payload">
    >();
    const empty = { upcasts: [] as const };
    // @ts-expect-error a command that never changed has no upcast module
    type Empty = CommandUpcastsCheck<Current, typeof empty>;
    expectTypeOf<ChainCheck<typeof empty.upcasts, Current, "command">>().toEqualTypeOf<
      UpcastsError<"upcasts is empty: a command that never changed has no upcast module">
    >();
    const plain = { upcasts: [v1, v2] };
    // @ts-expect-error a plain array is not a tuple
    type Plain = CommandUpcastsCheck<Current, typeof plain>;
    expectTypeOf<ChainCheck<typeof plain.upcasts, Current, "command">>().toEqualTypeOf<
      UpcastsError<"upcasts is a plain array, not a tuple: declare it with `satisfies Command.Upcasts` or `as const`">
    >();
    const annotated: CommandUpcasts<Current> = [v1, v2];
    // @ts-expect-error the annotation hides the links
    type Annotated = CommandUpcastsCheck<Current, { readonly upcasts: typeof annotated }>;
    expectTypeOf<ChainCheck<typeof annotated, Current, "command">>().toEqualTypeOf<
      UpcastsError<"upcasts is annotated with a type that hides its links: declare it with `satisfies Command.Upcasts` or `as const`, without an annotation">
    >();
    expectTypeOf<[Wrong, Empty, Plain, Annotated]>().not.toBeAny();
  });
});

describe("a command's upcast module", () => {
  it("holds upcasts, formerly or both, and nothing an event's takes besides", () => {
    expectTypeOf<typeof payOrderUpcasts>().toExtend<CommandUpcastsModule>();
    expectTypeOf<{ readonly formerly: readonly ["PlaceOrder"] }>().toExtend<CommandUpcastsModule>();
    expectTypeOf<Record<never, never>>().not.toExtend<CommandUpcastsModule>();
    expectTypeOf<{ readonly formerly: "PlaceOrder" }>().not.toExtend<CommandUpcastsModule>();
  });

  it("sits in its command's entry of the registry", () => {
    expectTypeOf<typeof registry>().toExtend<Registry>();
    expectTypeOf<
      (typeof registry)["aggregates"]["order"]["commands"]["payOrder"]["upcasts"]
    >().toEqualTypeOf<typeof payOrderUpcasts>();
    expectTypeOf<
      (typeof registry)["aggregates"]["order"]["literals"]["commands"]["payOrder"]["formerly"]
    >().toEqualTypeOf<readonly ["SettleOrder"]>();
  });
});
