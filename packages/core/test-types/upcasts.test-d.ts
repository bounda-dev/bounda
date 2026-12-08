import type { PayloadOf, Upcast, UpcastContext, Upcasts, UpcastsCheck } from "@bounda-dev/core";
import { describe, expectTypeOf, it } from "vitest";
import type { ChainCheck, UpcastsError } from "../src/modules/upcast.ts";
import type { Event as OrderPlaced } from "./fixtures/order-app/app/domain/order/+types/order-placed.ts";
import { upcasts } from "./fixtures/order-app/app/domain/order/order-placed.upcast.ts";

interface PayloadV1 {
  readonly customerId: string;
  readonly lines: readonly {
    readonly sku: string;
    readonly quantity: number;
    readonly price: number;
  }[];
}

describe("Event.Upcasts", () => {
  it("accepts a chain whose last step returns the current payload", () => {
    expectTypeOf(upcasts).toMatchTypeOf<OrderPlaced.Upcasts>();
    const two = [
      (payload: { readonly total: number }) => ({ customerId: "", total: payload.total }),
      (payload: { readonly customerId: string; readonly total: number }) => ({
        customerId: payload.customerId,
        lines: [{ sku: "x", quantity: 1, unitPrice: payload.total }],
      }),
    ] satisfies OrderPlaced.Upcasts;
    void two;
  });

  it("refuses a last step that does not produce the current payload, and an empty chain", () => {
    const dropsLines = (payload: PayloadV1) => ({ customerId: payload.customerId });
    // @ts-expect-error the last upcast must return today's payload
    const wrong = [dropsLines] satisfies OrderPlaced.Upcasts;
    void wrong;
    // @ts-expect-error at least one upcast; an event that never changed has no upcast module
    const none = [] satisfies OrderPlaced.Upcasts;
    void none;
    const notAFunction = { total: 1 };
    // @ts-expect-error every step is a function of the previous payload
    const objects = [notAFunction] satisfies OrderPlaced.Upcasts;
    void objects;
  });

  it("is the generic the +types file specialises", () => {
    expectTypeOf<OrderPlaced.Upcasts>().toEqualTypeOf<
      Upcasts<OrderPlaced.EvolveArgs["event"]["payload"]>
    >();
  });

  it("gives each step a read-only context typed as the stored event's fields, the type it was stored under included", () => {
    expectTypeOf<Parameters<Upcast<unknown, unknown>>[1]>().toEqualTypeOf<UpcastContext>();
    expectTypeOf<UpcastContext>().toEqualTypeOf<{
      readonly type: string;
      readonly aggregateId: string;
      readonly timestamp: string;
      readonly version: number;
    }>();
    const withContext = [
      (payload: { readonly total: number }, context) => ({
        customerId: String(context.version),
        total: payload.total,
      }),
      (payload: { readonly customerId: string; readonly total: number }) => ({
        customerId: payload.customerId,
        lines: [{ sku: "x", quantity: 1, unitPrice: payload.total }],
      }),
    ] satisfies OrderPlaced.Upcasts;
    void withContext;
  });
});

interface Current {
  readonly customerId: string;
  readonly total: number;
}
interface Mid {
  readonly total: number;
}

const v1 = (payload: { readonly amount: number }): Mid => ({ total: payload.amount });
const v2 = (payload: Mid, context: UpcastContext): Current => ({
  customerId: context.aggregateId,
  total: payload.total,
});
const v3 = (payload: Current): Current => payload;
const toNumber = (payload: Mid): number => payload.total;

describe("UpcastsCheck", () => {
  it("accepts one-, two- and three-link chains, as const or satisfies", () => {
    const one = { upcasts: [(payload: Mid): Current => ({ customerId: "", ...payload })] } as const;
    const two = { upcasts: [v1, v2] as const };
    const three = { upcasts: [v1, v2, v3] satisfies Upcasts<Current> };
    expectTypeOf<UpcastsCheck<Current, typeof one>>().toEqualTypeOf<typeof one>();
    expectTypeOf<UpcastsCheck<Current, typeof two>>().toEqualTypeOf<typeof two>();
    expectTypeOf<UpcastsCheck<Current, typeof three>>().toEqualTypeOf<typeof three>();
  });

  it("leaves the first link's input free and accepts a link that ignores the context, reads part of it, or takes it as optional", () => {
    const first = { upcasts: [(payload: unknown): Current => payload as Current] as const };
    expectTypeOf<UpcastsCheck<Current, typeof first>>().toEqualTypeOf<typeof first>();
    const partial = {
      upcasts: [
        v1,
        (payload: Mid, context?: { readonly version: number }): Current => ({
          customerId: String(context?.version),
          total: payload.total,
        }),
      ] as const,
    };
    expectTypeOf<UpcastsCheck<Current, typeof partial>>().toEqualTypeOf<typeof partial>();
  });

  it("refuses a link that does not accept what the previous one returns", () => {
    const broken = { upcasts: [v2, v1] as const };
    // @ts-expect-error the second link wants `{ amount }` but the first returns the current payload
    type Broken = UpcastsCheck<Current, typeof broken>;
    expectTypeOf<ChainCheck<typeof broken.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<"upcasts[1] does not accept what the previous upcast returns">
    >();
    const middle = { upcasts: [v1, toNumber, v3] as const };
    // @ts-expect-error the last link cannot accept the number the middle one returns
    type Middle = UpcastsCheck<Current, typeof middle>;
    expectTypeOf<ChainCheck<typeof middle.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<"upcasts[2] does not accept what the previous upcast returns">
    >();
    expectTypeOf<[Broken, Middle]>().not.toBeAny();
  });

  it("refuses a link, the first one included, that asks for a context of its own or for more parameters", () => {
    const regional = (payload: Mid, context: { readonly region: string }): Current => ({
      customerId: context.region,
      total: payload.total,
    });
    const extra = (payload: Mid, context: UpcastContext, rate: number): Current => ({
      customerId: context.aggregateId,
      total: payload.total * rate,
    });
    const asked = "asks for more than an upcast is given: the payload and an UpcastContext";
    const firstRegional = { upcasts: [regional] as const };
    // @ts-expect-error the first link wants a `region` no upcast is given
    type FirstRegional = UpcastsCheck<Current, typeof firstRegional>;
    expectTypeOf<ChainCheck<typeof firstRegional.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<`upcasts[0] ${typeof asked}`>
    >();
    const firstExtra = { upcasts: [extra] as const };
    // @ts-expect-error the first link wants a third parameter
    type FirstExtra = UpcastsCheck<Current, typeof firstExtra>;
    expectTypeOf<ChainCheck<typeof firstExtra.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<`upcasts[0] ${typeof asked}`>
    >();
    const laterRegional = { upcasts: [v1, regional] as const };
    // @ts-expect-error the second link wants a `region` no upcast is given
    type LaterRegional = UpcastsCheck<Current, typeof laterRegional>;
    expectTypeOf<ChainCheck<typeof laterRegional.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<`upcasts[1] ${typeof asked}`>
    >();
    const laterExtra = { upcasts: [v1, extra] as const };
    // @ts-expect-error the second link wants a third parameter
    type LaterExtra = UpcastsCheck<Current, typeof laterExtra>;
    expectTypeOf<ChainCheck<typeof laterExtra.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<`upcasts[1] ${typeof asked}`>
    >();
    expectTypeOf<[FirstRegional, FirstExtra, LaterRegional, LaterExtra]>().not.toBeAny();
  });

  it("refuses a link that is not a function, a chain that is not an array, and a link without a payload parameter", () => {
    const notFunction = { upcasts: [1] as const };
    // @ts-expect-error every link is a function
    type NotFunction = UpcastsCheck<Current, typeof notFunction>;
    expectTypeOf<ChainCheck<typeof notFunction.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<"upcasts[0] is not a function">
    >();
    const notArray = { upcasts: 1 };
    // @ts-expect-error `upcasts` is an array
    type NotArray = UpcastsCheck<Current, typeof notArray>;
    expectTypeOf<ChainCheck<typeof notArray.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<"upcasts is not an array">
    >();
    const noParameter = { upcasts: [v1, (): Current => ({ customerId: "", total: 0 })] as const };
    // @ts-expect-error the second link declares no payload parameter
    type NoParameter = UpcastsCheck<Current, typeof noParameter>;
    expectTypeOf<ChainCheck<typeof noParameter.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<"upcasts[1] declares no payload parameter, so it cannot accept what the previous upcast returns">
    >();
    expectTypeOf<[NotFunction, NotArray, NoParameter]>().not.toBeAny();
  });

  it("refuses a last link that does not return the current payload", () => {
    const wrong = { upcasts: [v1] as const };
    // @ts-expect-error `Mid` lacks `customerId`
    type Wrong = UpcastsCheck<Current, typeof wrong>;
    expectTypeOf<ChainCheck<typeof wrong.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<"the last upcast does not return the event's current payload">
    >();
    expectTypeOf<Wrong>().not.toBeAny();
  });

  it("checks the line the generator emits against real modules", () => {
    type Module = typeof import("./fixtures/order-app/app/domain/order/order-placed.ts");
    type Good = typeof import("./fixtures/order-app/app/domain/order/order-placed.upcast.ts");
    expectTypeOf<UpcastsCheck<PayloadOf<Module>, Good>>().toEqualTypeOf<Good>();
    type BrokenModule = typeof import("./fixtures/broken-order-placed.upcast.ts");
    type PlainModule = { readonly upcasts: BrokenModule["plainUpcasts"] };
    // @ts-expect-error the second link wants `{ amount }`, which the first does not return
    type Broken = UpcastsCheck<PayloadOf<Module>, BrokenModule>;
    expectTypeOf<ChainCheck<BrokenModule["upcasts"], PayloadOf<Module>>>().toEqualTypeOf<
      UpcastsError<"upcasts[1] does not accept what the previous upcast returns">
    >();
    // @ts-expect-error a plain array is no tuple, so the chain cannot be checked
    type BrokenPlain = UpcastsCheck<PayloadOf<Module>, PlainModule>;
    expectTypeOf<ChainCheck<PlainModule["upcasts"], PayloadOf<Module>>>().toEqualTypeOf<
      UpcastsError<"upcasts is a plain array, not a tuple: declare it with `satisfies Event.Upcasts` or `as const`">
    >();
    expectTypeOf<[Broken, BrokenPlain]>().not.toBeAny();
  });

  it("refuses a plain array and an empty chain", () => {
    const plain = { upcasts: [v1, v2] };
    // @ts-expect-error a plain array is not a tuple: use `satisfies Event.Upcasts` or `as const`
    type Plain = UpcastsCheck<Current, typeof plain>;
    expectTypeOf<ChainCheck<typeof plain.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<"upcasts is a plain array, not a tuple: declare it with `satisfies Event.Upcasts` or `as const`">
    >();
    const empty = { upcasts: [] as const };
    // @ts-expect-error an event that never changed has no upcast module
    type Empty = UpcastsCheck<Current, typeof empty>;
    expectTypeOf<ChainCheck<typeof empty.upcasts, Current>>().toEqualTypeOf<
      UpcastsError<"upcasts is empty: an event that never changed has no upcast module">
    >();
    expectTypeOf<[Plain, Empty]>().not.toBeAny();
  });

  it("refuses an upcasts export annotated with Upcasts, which hides its links", () => {
    const annotated: Upcasts<Current> = [v1, v2];
    // @ts-expect-error the annotation hides the links: use `satisfies Event.Upcasts` or `as const`
    type Annotated = UpcastsCheck<Current, { readonly upcasts: typeof annotated }>;
    expectTypeOf<ChainCheck<typeof annotated, Current>>().toEqualTypeOf<
      UpcastsError<"upcasts is annotated with a type that hides its links: declare it with `satisfies Event.Upcasts` or `as const`, without an annotation">
    >();
    expectTypeOf<Annotated>().not.toBeAny();
  });
});
