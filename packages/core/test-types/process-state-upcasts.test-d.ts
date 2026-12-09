import type {
  EmptyPayload,
  ProcessDeadlineFields,
  ProcessRenamedDeadlines,
  ProcessStateInputOf,
  ProcessStateOf,
  StateUpcastsCheck,
  UpcastContext,
  Upcasts,
} from "@bounda-dev/core";
import { describe, expectTypeOf, it } from "vitest";
import type { ChainCheck, RenamesCheck, UpcastsError } from "../src/modules/upcast.ts";
import type { Process as OrderPayment } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/index.ts";
import {
  deadlines,
  upcasts,
} from "./fixtures/order-app/app/domain/order/processes/order-payment/state.upcast.ts";

type Module =
  typeof import("./fixtures/order-app/app/domain/order/processes/order-payment/index.ts");
type StateUpcastModule =
  typeof import("./fixtures/order-app/app/domain/order/processes/order-payment/state.upcast.ts");

interface Current {
  readonly total: number;
  readonly currency?: string;
}
interface Former {
  readonly amount: number;
}

const v1 = (state: Former): Current => ({ total: state.amount });
const v2 = (state: Current, context: UpcastContext): Current => ({
  ...state,
  currency: context.aggregateId,
});
const toNumber = (state: Former): number => state.amount;

describe("Process.StateUpcasts", () => {
  it("is the chain of upcasts to what the state schema takes, its input, defaults left out", () => {
    expectTypeOf<OrderPayment.StateUpcasts>().toEqualTypeOf<Upcasts<ProcessStateInputOf<Module>>>();
    expectTypeOf(upcasts).toMatchTypeOf<OrderPayment.StateUpcasts>();
    expectTypeOf<ProcessStateInputOf<Module>["reminders"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<ProcessStateOf<Module>["reminders"]>().toEqualTypeOf<number>();
  });

  it("refuses a last upcast that returns what the schema does not take", () => {
    const toText = (state: Former) => ({ reminders: String(state.amount) });
    // @ts-expect-error `reminders` must be a number
    const wrong = [toText] satisfies OrderPayment.StateUpcasts;
    void wrong;
  });

  it("takes no state for a process that declares none", () => {
    expectTypeOf<
      ProcessStateInputOf<{ readonly config: () => object }>
    >().toEqualTypeOf<EmptyPayload>();
  });
});

describe("Process.RenamedDeadlines", () => {
  it("takes each name a deadline had before onto a deadline field of the state now", () => {
    expectTypeOf<OrderPayment.RenamedDeadlines>().toEqualTypeOf<ProcessRenamedDeadlines<Module>>();
    expectTypeOf<OrderPayment.RenamedDeadlines>().toEqualTypeOf<
      Readonly<Record<string, "nextReminder">>
    >();
    expectTypeOf(deadlines).toEqualTypeOf<{ reminder: "nextReminder" }>();
  });

  it("refuses a target that is no deadline field of the state now", () => {
    // @ts-expect-error `reminders` is a field of the state, but no deadline()
    const wrong = { reminder: "reminders" } satisfies OrderPayment.RenamedDeadlines;
    void wrong;
  });
});

describe("StateUpcastsCheck", () => {
  it("checks the line the generator emits against the fixture's state.upcast.ts", () => {
    expectTypeOf<OrderPayment.StateUpcastsCheck>().toEqualTypeOf<StateUpcastModule>();
    expectTypeOf<
      StateUpcastsCheck<
        ProcessStateInputOf<Module>,
        StateUpcastModule,
        ProcessDeadlineFields<Module>
      >
    >().toEqualTypeOf<StateUpcastModule>();
  });

  it("accepts a chain whose links fit and whose last returns the current state", () => {
    const two = { upcasts: [v1, v2] as const };
    expectTypeOf<StateUpcastsCheck<Current, typeof two>>().toEqualTypeOf<typeof two>();
  });

  it("names the state, never an event, in what it refuses", () => {
    const last = { upcasts: [toNumber] as const };
    // @ts-expect-error the last link returns a number
    type Last = StateUpcastsCheck<Current, typeof last>;
    expectTypeOf<ChainCheck<typeof last.upcasts, Current, "state">>().toEqualTypeOf<
      UpcastsError<"the last upcast does not return the process's current state">
    >();
    const empty = { upcasts: [] as const };
    // @ts-expect-error a state that never changed has no state.upcast.ts
    type Empty = StateUpcastsCheck<Current, typeof empty>;
    expectTypeOf<ChainCheck<typeof empty.upcasts, Current, "state">>().toEqualTypeOf<
      UpcastsError<"upcasts is empty: a process state that never changed has no state.upcast.ts">
    >();
    const plain = { upcasts: [v1, v2] };
    // @ts-expect-error a plain array is no tuple
    type Plain = StateUpcastsCheck<Current, typeof plain>;
    expectTypeOf<ChainCheck<typeof plain.upcasts, Current, "state">>().toEqualTypeOf<
      UpcastsError<"upcasts is a plain array, not a tuple: declare it with `satisfies Process.StateUpcasts` or `as const`">
    >();
    const annotated: Upcasts<Current> = [v1, v2];
    // @ts-expect-error the annotation hides the links
    type Annotated = StateUpcastsCheck<Current, { readonly upcasts: typeof annotated }>;
    expectTypeOf<ChainCheck<typeof annotated, Current, "state">>().toEqualTypeOf<
      UpcastsError<"upcasts is annotated with a type that hides its links: declare it with `satisfies Process.StateUpcasts` or `as const`, without an annotation">
    >();
    const bare = { upcasts: [v1, (): Current => ({ total: 0 })] as const };
    // @ts-expect-error the second link declares no state parameter
    type Bare = StateUpcastsCheck<Current, typeof bare>;
    expectTypeOf<ChainCheck<typeof bare.upcasts, Current, "state">>().toEqualTypeOf<
      UpcastsError<"upcasts[1] declares no state parameter, so it cannot accept what the previous upcast returns">
    >();
    const asking = {
      upcasts: [
        (state: Former, context: { readonly region: string }) => ({
          total: state.amount,
          currency: context.region,
        }),
      ] as const,
    };
    // @ts-expect-error the link wants a `region` no upcast is given
    type Asking = StateUpcastsCheck<Current, typeof asking>;
    expectTypeOf<ChainCheck<typeof asking.upcasts, Current, "state">>().toEqualTypeOf<
      UpcastsError<"upcasts[0] asks for more than an upcast is given: the state and an UpcastContext">
    >();
    expectTypeOf<[Last, Empty, Plain, Annotated, Bare, Asking]>().not.toBeAny();
  });

  it("holds deadlines to names a deadline had before, each onto a deadline of the state now", () => {
    const renames = {
      upcasts: [v1] as const,
      deadlines: { reminder: "nudge", firstReminder: "nudge" } as const,
    };
    expectTypeOf<StateUpcastsCheck<Current, typeof renames, "nudge">>().toEqualTypeOf<
      typeof renames
    >();
    const elsewhere = { upcasts: [v1] as const, deadlines: { reminder: "total" } as const };
    // @ts-expect-error `total` is no deadline of the state now
    type Elsewhere = StateUpcastsCheck<Current, typeof elsewhere, "nudge">;
    expectTypeOf<RenamesCheck<typeof elsewhere.deadlines, "nudge">>().toEqualTypeOf<{
      readonly reminder: UpcastsError<"deadlines.reminder names total, which is no deadline() of the state now">;
    }>();
    const now = { upcasts: [v1] as const, deadlines: { nudge: "nudge" } as const };
    // @ts-expect-error `nudge` is a deadline of the state now
    type Now = StateUpcastsCheck<Current, typeof now, "nudge">;
    expectTypeOf<RenamesCheck<typeof now.deadlines, "nudge">>().toEqualTypeOf<{
      readonly nudge: UpcastsError<"deadlines.nudge: nudge is a deadline() of the state now, so it cannot be a name one had before">;
    }>();
    const timeout = { upcasts: [v1] as const, deadlines: { timeout: "nudge" } as const };
    // @ts-expect-error the timeout keeps its name
    type Timeout = StateUpcastsCheck<Current, typeof timeout, "nudge">;
    expectTypeOf<RenamesCheck<typeof timeout.deadlines, "nudge">>().toEqualTypeOf<{
      readonly timeout: UpcastsError<"deadlines.timeout: the timeout is no deadline() of the state, and keeps its name">;
    }>();
    const plain = { upcasts: [v1] as const, deadlines: { reminder: "nudge" } };
    // @ts-expect-error a plain object forgets the names
    type Plain = StateUpcastsCheck<Current, typeof plain, "nudge">;
    expectTypeOf<RenamesCheck<typeof plain.deadlines, "nudge">>().toEqualTypeOf<{
      readonly reminder: UpcastsError<"deadlines.reminder is a plain string: declare deadlines with `satisfies Process.RenamedDeadlines` or `as const`">;
    }>();
    const listed = { upcasts: [v1] as const, deadlines: ["nudge"] as const };
    // @ts-expect-error deadlines is an object of names, not a list of them
    type Listed = StateUpcastsCheck<Current, typeof listed, "nudge">;
    expectTypeOf<RenamesCheck<typeof listed.deadlines, "nudge">>().toEqualTypeOf<
      UpcastsError<"deadlines is not an object of the names deadlines had before to the ones they have now">
    >();
    // @ts-expect-error a state with no deadline renames none
    type None = StateUpcastsCheck<Current, typeof renames>;
    expectTypeOf<[Elsewhere, Now, Timeout, Plain, Listed, None]>().not.toBeAny();
  });
});
