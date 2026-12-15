import { describe, expect, it } from "vitest";
import type { StoredEventTypeMarks } from "../../adapter/storage/event-store.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import type { Upcast, UpcastContext } from "../../modules/upcast.ts";
import { marksSetFingerprint, withStoredMarks } from "../personal-data/stored-marks.ts";
import { PROCESS_EVENTS, processAggregateType } from "../process/lifecycle.ts";
import { buildAggregates } from "./build-aggregates.ts";
import {
  checkNullReads,
  EVERY_UNION_UP_TO,
  PROBE_BUDGET,
  probeContext,
  probedFrom,
  probeUpcasts,
  probeValue,
  probing,
} from "./null-reads.ts";

type Shape = Readonly<Record<string, unknown>>;

interface Person {
  readonly email: string;
  readonly name: string;
}

const CONTEXT: UpcastContext = {
  type: "EmailGiven",
  aggregateId: "c-1",
  timestamp: "2026-01-01T00:00:00.000Z",
  version: 1,
};

const probe = (
  upcasts: readonly Upcast<never, unknown>[],
  { from = 1, nulled = [] }: { readonly from?: number; readonly nulled?: readonly string[] } = {},
) =>
  probeUpcasts({
    upcasts,
    from,
    context: CONTEXT,
    fields: ["email", "name"],
    nulled: new Set(nulled),
  });

describe("probeUpcasts", () => {
  it("runs the upcasts from the stored version on, each value of the shape telling the field it came from", () => {
    const upcasts = [
      (payload: Person) => ({ ...payload, checked: true }),
      ({ email, name, checked }: Person & { readonly checked: boolean }) => ({
        mail: email.trim().toLowerCase(),
        size: email.length,
        name,
        checked,
      }),
    ];

    const { shape } = probe(upcasts) as { shape: Shape };
    expect(probedFrom(shape.mail)).toBe("email");
    expect(probedFrom(shape.size)).toBe("email");
    expect(probedFrom(shape.name)).toBe("name");
    expect(shape.checked).toBe(true);
    // Past the first, read for a field it never held.
    expect(probedFrom((probe(upcasts, { from: 2 }) as { shape: Shape }).shape.checked)).toBe(
      "checked",
    );
    expect(probedFrom("email")).toBeNull();
    expect(probedFrom({})).toBeNull();
  });

  it("tells the fields the upcasts read beside the payload's, and each read of the context", () => {
    const strays = new Set<string>();
    const { shape, strays: read } = probeUpcasts({
      upcasts: [
        ({ email, ...rest }: Person & { readonly kind?: unknown }, context: UpcastContext) => ({
          ...rest,
          mail: email,
          at: `${context.type}${context.version}`,
        }),
        (payload: Shape) => ({ ...payload, consent: payload.consent }),
      ],
      from: 1,
      context: probeContext("EmailGiven", strays),
      fields: ["email", "name"],
      nulled: new Set(),
    }) as { shape: Shape; strays: ReadonlySet<string> };

    expect(probedFrom(shape.mail)).toBe("email");
    expect(probedFrom(shape.name)).toBe("name");
    expect(shape.at).toBe("EmailGiven1");
    // Read of a shape the upcasts made, a field is none of the probe's.
    expect(read).toEqual(new Set());
    expect(strays).toEqual(new Set(["type", "version"]));
    const { strays: beside } = probeUpcasts({
      upcasts: [(payload: Shape) => ({ mail: payload.email, kind: payload.kind })],
      from: 1,
      context: CONTEXT,
      fields: ["email"],
      nulled: new Set(),
    }) as { strays: ReadonlySet<string> };
    expect(beside).toEqual(new Set(["kind"]));
    const elsewhere = new Set<string>();
    probeUpcasts({
      upcasts: [
        (payload: Shape, context: UpcastContext) => ({
          ...payload,
          at: `${context.aggregateId}${context.timestamp}`,
        }),
      ],
      from: 1,
      context: probeContext("EmailGiven", elsewhere),
      fields: ["email"],
      nulled: new Set(),
    });
    expect(elsewhere).toEqual(new Set(["aggregateId", "timestamp"]));
  });

  it("hands a field nulled as null, and names the upcast that throws on it", () => {
    const upcasts = [
      ({ email, name }: Person) => ({ email: email ?? "none", name }),
      ({ email, name }: Person) => ({ email, name: name.trim() }),
    ];

    expect(probe(upcasts, { nulled: ["email"] })).toEqual({
      shape: { email: "none", name: expect.anything() },
      strays: new Set(),
    });
    expect(probe(upcasts, { nulled: ["name"] })).toEqual({ threw: 1 });
    expect(probe(upcasts.slice(1), { nulled: ["name"] })).toEqual({ threw: 0 });
  });

  it("ends as one that throws a run that never ends on a probe, and counts nothing outside a run", () => {
    const unpadded = ({ email, ...rest }: Person) => {
      let left = email ?? "";
      while (left.startsWith("0")) left = left.slice(1);
      return { ...rest, email: left };
    };

    expect(probe([unpadded])).toEqual({ threw: 0 });
    // Past the budget by reads alone, and by calls alone.
    const walked = ({ email, ...rest }: Person) => {
      let node: unknown = email;
      for (let read = 0; read < 20_000; read += 1) node = (node as { readonly next: unknown }).next;
      return { ...rest, email: node };
    };
    const called = ({ email, ...rest }: Person) => {
      let call = email as unknown as () => unknown;
      for (let read = 0; read < 20_000; read += 1) call = call() as () => unknown;
      return { ...rest, email: call };
    };
    expect(probe([walked])).toEqual({ threw: 0 });
    expect(probe([called])).toEqual({ threw: 0 });
    expect(probe([unpadded], { nulled: ["email"] })).toEqual({
      shape: { email: "", name: expect.anything() },
      strays: new Set(),
    });
    const { shape } = probe([(payload: Person) => payload]) as { shape: Shape };
    const email = shape.email as { readonly trim: () => unknown };
    let trimmed: unknown = email;
    for (let read = 0; read < 20_000; read += 1) trimmed = email.trim();
    expect(probedFrom(trimmed)).toBe("email");
  });

  it("lets a run read probes as often as its budget, and throws on the read past it", () => {
    const walked = (reads: number) => () => {
      let node = probeValue("email");
      for (let read = 0; read < reads; read += 1) node = (node as { readonly next: unknown }).next;
      return probedFrom(node);
    };

    expect(probing(walked(PROBE_BUDGET))).toBe("email");
    expect(() => probing(walked(PROBE_BUDGET + 1))).toThrow(
      new RangeError("A probe was read more than any upcast reads a value"),
    );
  });

  it("gives every value as one of the kind it is read as, iterates none, and never awaits one, the payload a plain object to its prototype", () => {
    const { shape } = probe([
      (payload: Person & { readonly count: number; readonly items: readonly string[] }) => ({
        text: `${payload.name}`,
        twice: payload.count * 2,
        added: payload.name + 1,
        ordered: payload.name < "00",
        items: [...payload.items],
        joined: ([] as unknown[]).concat(payload.name).length,
        tag: Object.prototype.toString.call(payload.name),
        thenable: typeof (payload.name as unknown as PromiseLike<string>).then,
        whole: String(payload),
      }),
    ]);

    expect(shape).toEqual({
      text: "0",
      twice: 0,
      added: "01",
      ordered: false,
      items: [],
      joined: 1,
      tag: "[object Function]",
      thenable: "undefined",
      whole: "[object Object]",
    });
  });
});

const same = ({ state }: { readonly state: object }) => state;

const aggregatesOf = (
  aggregates: Readonly<Record<string, object>>,
  sets: readonly StoredEventTypeMarks[] = [],
) =>
  withStoredMarks(
    buildAggregates({
      registry: { aggregates, readModels: {} } as unknown as Registry,
      ports: {},
    }),
    sets,
  );

const aggregateOf = (events: object, upcasts: object) => ({
  events,
  upcasts,
  commands: {},
  policies: {},
  processes: {},
});

// The email and the consent to use it, each marked or not.
const emailGiven = (marked: readonly string[] = ["consent", "email"]) => ({
  payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
    z.object({
      consent: (marked.includes("consent") ? personal : notPersonal)(z.boolean()),
      email: (marked.includes("email") ? personal : notPersonal)(z.string()).nullable(),
    }),
  evolve: same,
});

interface Given {
  readonly consent: boolean | null;
  readonly email: string | null;
}

const customerOf = (upcasts: readonly unknown[], marked?: readonly string[]) =>
  aggregateOf({ emailGiven: emailGiven(marked) }, { emailGiven: { upcasts } });

// Exactly so: a message that holds more fails too.
const refusalOf = (...problems: readonly string[]) =>
  new ConfigurationError(
    `An upcaster must read null in every field marked personal, as forgetting a person or redacting a field leaves it there, or every event it reads fails once forgotten. Make these read null:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
  );

const check = (aggregates: ReturnType<typeof aggregatesOf>) => () => checkNullReads({ aggregates });

const setOf = (
  type: string,
  fields: readonly string[],
  aggregateType = "customer",
): StoredEventTypeMarks => {
  const marks = {
    person: null,
    fields,
    categories: Object.fromEntries(fields.map((field) => [field, "default"])),
  };
  return {
    aggregateType,
    type,
    fingerprint: marksSetFingerprint(marks),
    marks,
    begins: false,
    firstSeenAt: "2026-01-01T00:00:00.000Z",
    sealedThrough: null,
  };
};

describe("checkNullReads", () => {
  it("refuses an upcast that reads a personal field it cannot read as null, naming the type, the upcast and the field", () => {
    const careless = aggregatesOf({
      customer: customerOf([
        ({ consent, email }: { consent: boolean | null; email: string }) => ({
          consent,
          email: consent ? email.toLowerCase() : null,
        }),
      ]),
    });

    expect(check(careless)).toThrow(
      refusalOf(
        'customer.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1',
      ),
    );
  });

  it("starts an upcast that reads null where it reads a value", () => {
    const careful = aggregatesOf({
      customer: customerOf([
        ({ consent, email }: { consent: boolean | null; email: string | null }) => ({
          consent,
          email: consent ? (email?.toLowerCase() ?? null) : null,
        }),
      ]),
    });

    expect(check(careful)).not.toThrow();
  });

  it("starts an upcast that reads null, though it never ends on what it reads of a probe", () => {
    const unpadded = aggregatesOf({
      customer: customerOf([
        ({ consent, email }: Given) => {
          let left = email ?? "";
          while (left.startsWith("0")) left = left.slice(1);
          return { consent, email: left };
        },
      ]),
    });

    expect(check(unpadded)).not.toThrow();
  });

  it("probes a field only a set the store recorded marks, and never runs the upcasts of a type nothing marks", () => {
    let runs = 0;
    const trimming = customerOf(
      [
        ({ consent, email }: { consent: boolean; email: string }) => {
          runs += 1;
          return { consent, email: email.trim() };
        },
      ],
      [],
    );

    expect(check(aggregatesOf({ customer: trimming }))).not.toThrow();
    const markedNothing = {
      ...setOf("EmailGiven", []),
      marks: null,
      fingerprint: marksSetFingerprint(null),
    };
    expect(check(aggregatesOf({ customer: trimming }, [markedNothing]))).not.toThrow();
    expect(runs).toBe(0);
    expect(check(aggregatesOf({ customer: trimming }, [setOf("EmailGiven", ["email"])]))).toThrow(
      refusalOf(
        'customer.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1',
      ),
    );
  });

  it("names every upcast that throws on a field, by the earliest version that reaches it", () => {
    const kept = ({ consent, email }: { consent: boolean; email: string | null }) => ({
      consent,
      email,
    });
    const trimmed = ({ consent, email }: { consent: boolean; email: string }) => ({
      consent,
      email: email.trim(),
    });
    const lowered = ({ consent, email }: { consent: boolean; email: string | null }) => ({
      consent,
      email: email?.toLowerCase() ?? null,
    });
    const shouted = ({ consent, email }: { consent: boolean; email: string }) => ({
      consent,
      email: email.toUpperCase(),
    });

    expect(check(aggregatesOf({ customer: customerOf([kept, trimmed, lowered]) }))).toThrow(
      refusalOf(
        'customer.EmailGiven: its upcaster from version 2 throws when "email" is null in an event stored in version 1',
      ),
    );
    expect(check(aggregatesOf({ customer: customerOf([trimmed, lowered, shouted]) }))).toThrow(
      refusalOf(
        'customer.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1',
        'customer.EmailGiven: its upcaster from version 3 throws when "email" is null in an event stored in version 2',
      ),
    );
  });

  // Stored as `AddressSet` before it was renamed, and as `PhoneSet` before it was merged in.
  const contactOf = (careless: (type: string) => boolean) =>
    aggregatesOf({
      customer: aggregateOf(
        {
          contactSet: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                address: personal(z.string()).nullable().optional(),
                phone: personal(z.string()).nullable().optional(),
              }),
            evolve: same,
          },
        },
        {
          contactSet: {
            formerly: ["AddressSet"],
            merged: ["PhoneSet"],
            upcasts: [
              ({ value }: { value: string | null }, { type }: UpcastContext) =>
                careless(type)
                  ? { phone: (value as string).trim() }
                  : { address: value?.trim() ?? null },
            ],
          },
        },
      ),
    });

  it.each([
    ["one", (type: string) => type === "PhoneSet", " as PhoneSet"],
    ["the first of", (type: string) => type !== "AddressSet", ""],
  ])("names %s the names of its lineage an upcast throws on", (_which, careless, as) => {
    const contact = withStoredMarks(contactOf(careless), [setOf("AddressSet", ["value"])]);

    expect(() => checkNullReads({ aggregates: contact })).toThrow(
      refusalOf(
        `customer.ContactSet: its upcaster from version 1 throws when "value" is null in an event stored in version 1${as}`,
      ),
    );
  });

  it("refuses fields an upcast cannot read as null together, though it reads each alone, and only those alone where it cannot", () => {
    const parted = (trimmed: boolean) =>
      aggregatesOf({
        customer: aggregateOf(
          {
            addressParted: {
              payload: ({ z, personal }: EventPayloadArgs) =>
                z.object({ address: personal(z.string()) }),
              evolve: same,
            },
          },
          {
            addressParted: {
              upcasts: [
                ({ first, second }: { first: string | null; second: string | null }) => ({
                  address: trimmed
                    ? `${(first as string).trim()}${(second as string).trim()}`
                    : (first ?? second ?? (null as unknown as string).trim()),
                }),
              ],
            },
          },
        ),
      });
    const parts = [setOf("AddressParted", ["first", "second"])];
    const together = refusalOf(
      'customer.AddressParted: its upcaster from version 1 throws when "first", "second" are null in an event stored in version 1',
    );

    expect(() => checkNullReads({ aggregates: withStoredMarks(parted(false), parts) })).toThrow(
      together,
    );
    // Recorded one at a time, the later first.
    const apart = [setOf("AddressParted", ["second"]), setOf("AddressParted", ["first"])];
    expect(() => checkNullReads({ aggregates: withStoredMarks(parted(false), apart) })).toThrow(
      together,
    );
    expect(() => checkNullReads({ aggregates: withStoredMarks(parted(true), parts) })).toThrow(
      refusalOf(
        'customer.AddressParted: its upcaster from version 1 throws when "first" is null in an event stored in version 1',
        'customer.AddressParted: its upcaster from version 1 throws when "second" is null in an event stored in version 1',
      ),
    );
  });

  it.each([
    [
      "text",
      (email: unknown) => {
        if (typeof email !== "string") throw new TypeError("not text");
        return email.trim();
      },
    ],
    [
      "text that holds any",
      (email: unknown) => {
        if (typeof email !== "string" || email === "") throw new TypeError("no text");
        return email.trim();
      },
    ],
    [
      "a number",
      (email: unknown) => {
        if (typeof email !== "number") throw new TypeError("not a number");
        return `${email}@example.com`;
      },
    ],
  ])(
    "refuses an upcast that checks it reads %s, which throws on a value that takes any read and on null",
    (_kind, checked) => {
      const checking = aggregatesOf({
        customer: customerOf(
          [({ consent, email }: Given) => ({ consent, email: consent ? checked(email) : null })],
          ["email"],
        ),
      });

      expect(check(checking)).toThrow(
        refusalOf(
          'customer.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1',
        ),
      );
    },
  );

  it.each([
    [
      "checks the form of what it reads",
      ({ consent, email }: { consent: boolean; email: string }) => {
        if (typeof email !== "string" || !email.includes("@")) throw new TypeError("not an email");
        return { consent, email: email.trim() };
      },
    ],
    [
      "writes to its context",
      ({ consent, email }: { consent: boolean; email: string }, context: UpcastContext) => {
        (context as { type: string }).type = "EmailGiven";
        return { consent, email: email.trim() };
      },
    ],
  ])(
    "starts an upcast that throws on whatever it is tried with, as one that %s does",
    (_does, upcast) => {
      expect(check(aggregatesOf({ customer: customerOf([upcast]) }))).not.toThrow();
    },
  );

  it("lists every type it refuses, by aggregate and type", () => {
    const trimming = ({ email }: { email: string }) => ({ email: email.trim() });
    const careless = aggregatesOf({
      order: aggregateOf(
        { emailGiven: emailGiven(["email"]) },
        { emailGiven: { upcasts: [trimming] } },
      ),
      customer: aggregateOf(
        { emailGiven: emailGiven(["email"]), contactGiven: emailGiven(["email"]) },
        { emailGiven: { upcasts: [trimming] }, contactGiven: { upcasts: [trimming] } },
      ),
    });

    expect(check(careless)).toThrow(
      refusalOf(
        'customer.ContactGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1',
        'customer.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1',
        'order.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1',
      ),
    );
  });

  it("hands the upcasts a frozen context that names no stored event", () => {
    const seen: UpcastContext[] = [];
    checkNullReads({
      aggregates: aggregatesOf({
        customer: customerOf([
          (payload: Given, context: UpcastContext) => {
            seen.push(context);
            return payload;
          },
        ]),
      }),
    });

    expect(seen.length).toBeGreaterThan(0);
    for (const context of seen) {
      expect(context).toEqual({
        type: "EmailGiven",
        aggregateId: "",
        timestamp: "2000-01-01T00:00:00.000Z",
        version: 1,
      });
      expect(Object.isFrozen(context)).toBe(true);
    }
  });

  interface Contact {
    readonly name: string | null;
    readonly phone: string | null;
    readonly email: string | null;
  }

  // A name and the phone and email that reach its holder, both in `contact`, and since version 2
  // whether they can be reached.
  const contactGivenOf = (reachable: (given: Contact) => boolean) =>
    aggregatesOf({
      customer: aggregateOf(
        {
          contactGiven: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()).nullable(),
                phone: personal(z.string(), { category: "contact" as never }).nullable(),
                email: personal(z.string(), { category: "contact" as never }).nullable(),
                reachable: notPersonal(z.boolean()),
              }),
            evolve: same,
          },
        },
        {
          contactGiven: {
            upcasts: [(given: Contact) => ({ ...given, reachable: reachable(given) })],
          },
        },
      ),
    });

  it("refuses the fields of a category an upcast cannot read as null together, though it reads each alone and all of them, and starts one that reads them", () => {
    const careless = contactGivenOf(({ name, phone, email }) =>
      name === null ? false : (phone ?? (email as string)).length > 0,
    );
    const careful = contactGivenOf(({ name, phone, email }) =>
      name === null ? false : (phone ?? email ?? "").length > 0,
    );

    expect(check(careless)).toThrow(
      refusalOf(
        'customer.ContactGiven: its upcaster from version 1 throws when "email", "phone" are null in an event stored in version 1',
      ),
    );
    expect(check(careful)).not.toThrow();
  });

  it("refuses fields of different categories an upcast cannot read as null together, as a redaction of them leaves them", () => {
    const careless = contactGivenOf(({ name, phone, email }) =>
      email === null ? false : (name ?? (phone as string)).length > 0,
    );

    expect(check(careless)).toThrow(
      refusalOf(
        'customer.ContactGiven: its upcaster from version 1 throws when "name", "phone" are null in an event stored in version 1',
      ),
    );
  });

  it("names each set of fields an upcast cannot read as null, none that holds another", () => {
    const careless = contactGivenOf(
      ({ name, phone, email }) =>
        (phone as string).trim() !== "" && (name ?? (email as string)).length > 0,
    );

    expect(check(careless)).toThrow(
      refusalOf(
        'customer.ContactGiven: its upcaster from version 1 throws when "phone" is null in an event stored in version 1',
        'customer.ContactGiven: its upcaster from version 1 throws when "email", "name" are null in an event stored in version 1',
      ),
    );
  });

  // An event whose fields are each marked in the category given, the default one for `null`.
  const wideOf = (
    categories: Readonly<Record<string, string | null>>,
    upcast: (payload: Readonly<Record<string, string | null>>) => unknown,
  ) =>
    aggregatesOf({
      customer: aggregateOf(
        {
          wideGiven: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object(
                Object.fromEntries(
                  Object.entries(categories).map(([field, category]) => [
                    field,
                    personal(
                      z.string(),
                      category === null ? {} : { category: category as never },
                    ).nullable(),
                  ]),
                ),
              ),
            evolve: same,
          },
        },
        { wideGiven: { upcasts: [upcast] } },
      ),
    });

  // `size` fields of the default category, but `x` and `y`, each in a category of its own.
  const twoApart = (size: number) => ({
    ...Object.fromEntries(Array.from({ length: size - 2 }, (_, index) => [`f${index}`, null])),
    x: "x",
    y: "y",
  });

  // Throws once `first` and `second` are `null` and `third` is not.
  const throwsOnTwo =
    (first: string, second: string, third: string) =>
    (payload: Readonly<Record<string, string | null>>) =>
      payload[third] === null ? payload : (payload[first] ?? (payload[second] as string)).length;

  it("tries every set of up to EVERY_UNION_UP_TO fields, and past it each field alone and every union of whole categories", () => {
    const wideRefusal = (fields: string) =>
      refusalOf(
        `customer.WideGiven: its upcaster from version 1 throws when ${fields} are null in an event stored in version 1`,
      );

    expect(check(wideOf(twoApart(EVERY_UNION_UP_TO), throwsOnTwo("f0", "f1", "f2")))).toThrow(
      wideRefusal('"f0", "f1"'),
    );
    expect(
      check(wideOf(twoApart(EVERY_UNION_UP_TO + 1), throwsOnTwo("f0", "f1", "f2"))),
    ).not.toThrow();
    expect(check(wideOf(twoApart(EVERY_UNION_UP_TO + 1), throwsOnTwo("x", "y", "f0")))).toThrow(
      wideRefusal('"x", "y"'),
    );
    // Past it in categories too, each category alone and all of them.
    const ownCategories = Object.fromEntries(
      Array.from({ length: EVERY_UNION_UP_TO + 1 }, (_, index) => [`f${index}`, `c${index}`]),
    );
    expect(check(wideOf(ownCategories, throwsOnTwo("f0", "f1", "f2")))).not.toThrow();
  });

  it("names the sets of fields it refuses fewest first, then in code-point order", () => {
    const wideRefusal = (...fields: readonly string[]) =>
      refusalOf(
        ...fields.map(
          (each) =>
            `customer.WideGiven: its upcaster from version 1 throws when ${each} are null in an event stored in version 1`,
        ),
      );
    const throwsWhen =
      (...sets: readonly (readonly string[])[]) =>
      (payload: Readonly<Record<string, string | null>>) => {
        if (sets.some((set) => set.every((field) => payload[field] === null))) {
          throw new TypeError("null");
        }
        return payload;
      };
    const fieldsOf = (...names: readonly string[]) =>
      Object.fromEntries(names.map((name) => [name, null]));

    expect(
      check(wideOf(fieldsOf("a", "b", "c", "d"), throwsWhen(["a", "b", "c"], ["a", "d"]))),
    ).toThrow(wideRefusal('"a", "d"', '"a", "b", "c"'));
    expect(
      check(wideOf(fieldsOf("a", "ab", "c", "zz"), throwsWhen(["ab", "c"], ["a", "zz"]))),
    ).toThrow(wideRefusal('"a", "zz"', '"ab", "c"'));
    // Past it, whole categories, marked in the other order.
    const categorized = {
      ab: "one",
      c: "one",
      a: "two",
      zz: "two",
      ...fieldsOf(...Array.from({ length: EVERY_UNION_UP_TO - 3 }, (_, index) => `f${index}`)),
    };
    expect(check(wideOf(categorized, throwsWhen(["ab", "c"], ["a", "zz"])))).toThrow(
      wideRefusal('"a", "zz"', '"ab", "c"'),
    );
  });

  it("past EVERY_UNION_UP_TO fields, tries each alone, skips a union that holds one it refuses, and refuses the fewest fields of one it throws on", () => {
    const wideRefusal = (fields: string, are = "are") =>
      refusalOf(
        `customer.WideGiven: its upcaster from version 1 throws when ${fields} ${are} null in an event stored in version 1`,
      );
    // Its fields of the default category marked in reverse order.
    const wide = Object.fromEntries(Object.entries(twoApart(EVERY_UNION_UP_TO + 1)).reverse());
    type Wide = Readonly<Record<string, string | null>>;

    expect(
      check(
        wideOf(wide, (payload: Wide) =>
          payload.f1 === null ? payload : (payload.f0 as string).length,
        ),
      ),
    ).toThrow(wideRefusal('"f0"', "is"));
    expect(
      check(
        wideOf(
          wide,
          (payload: Wide) =>
            (payload.f0 as string).length + (payload.f1 ?? (payload.f2 as string)).length,
        ),
      ),
    ).toThrow(wideRefusal('"f0"', "is"));
    expect(
      check(wideOf(wide, (payload: Wide) => (payload.f1 ?? (payload.f2 as string)).length)),
    ).toThrow(wideRefusal('"f1", "f2"'));
  });

  it("probes a type once for the fields it probes, and again once a set the store recorded since marks more", () => {
    let runs = 0;
    const customer = customerOf(
      [
        ({ consent, email }: { consent: boolean; email: string | null }) => {
          runs += 1;
          return { consent, email };
        },
      ],
      ["consent"],
    );
    const started = aggregatesOf({ customer });

    checkNullReads({ aggregates: started });
    const once = runs;
    checkNullReads({ aggregates: started });
    expect(once).toBeGreaterThan(0);
    expect(runs).toBe(once);
    checkNullReads({ aggregates: withStoredMarks(started, [setOf("EmailGiven", ["email"])]) });
    expect(runs).toBeGreaterThan(once);
  });
});

const marked = ({ z, personal, person, notPersonal }: ProcessStateArgs) =>
  z.object({
    contact: personal(z.string()).nullable().default(null),
    customerId: person(z.string()).nullable().default(null),
    step: notPersonal(z.string()).default("new"),
  });

// A customer whose onboarding process's state marks `contact` and names the customer, unless told
// otherwise, with the upcasts of its `state.upcast.ts`.
const onboardingOf = (
  upcasts: readonly unknown[],
  state: (args: ProcessStateArgs) => unknown = marked,
) => ({
  ...aggregateOf({}, {}),
  processes: {
    onboarding: {
      module: { config: () => ({ startedBy: [] }), state },
      handlers: {},
      stateUpcasts: { upcasts },
    },
  },
});

interface Onboarding {
  readonly email: string | null;
  readonly customerId: string | null;
  readonly step: string;
}

describe("checkNullReads, of a process's state", () => {
  it("refuses an upcast that cannot read null in a field it carries into a marked one, by the name the stored state holds it under", () => {
    const careless = aggregatesOf({
      customer: onboardingOf([
        ({ email, ...rest }: Onboarding) => ({ ...rest, contact: (email as string).trim() }),
      ]),
    });

    expect(check(careless)).toThrow(
      refusalOf(
        'the state of the process customer.onboarding: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
      ),
    );
  });

  it("names a process that had other keys once, by the key it has now", () => {
    const careless = onboardingOf([
      ({ email, ...rest }: Onboarding) => ({ ...rest, contact: (email as string).trim() }),
    ]);
    const { onboarding } = careless.processes;
    const renamed = aggregatesOf({
      customer: {
        ...careless,
        processes: {
          onboarding: {
            ...onboarding,
            module: { ...onboarding.module, formerly: ["signup", "welcome"] },
          },
        },
      },
    });

    expect(check(renamed)).toThrow(
      refusalOf(
        'the state of the process customer.onboarding: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
      ),
    );
  });

  it("refuses one that cannot read null in a field it keeps marked, from every version that reaches it", () => {
    const careless = aggregatesOf({
      customer: onboardingOf([
        ({ email, ...rest }: Onboarding) => ({ ...rest, contact: email }),
        ({ contact, ...rest }: { readonly contact: string }) => ({
          ...rest,
          contact: contact.toLowerCase(),
        }),
      ]),
    });

    expect(check(careless)).toThrow(
      refusalOf(
        'the state of the process customer.onboarding: its upcaster from version 2 throws when "email" is null in a state stored in version 1',
        'the state of the process customer.onboarding: its upcaster from version 2 throws when "contact" is null in a state stored in version 2',
      ),
    );
  });

  it("follows what it carries into a record a marked field holds, however deep, and into one that holds itself", () => {
    const nested = aggregatesOf({
      customer: onboardingOf([
        ({ email, ...rest }: Onboarding) => ({
          ...rest,
          contact: { kind: null, lines: [{ at: { home: { text: (email as string).trim() } } }] },
        }),
      ]),
    });
    const cyclic = aggregatesOf({
      customer: onboardingOf([
        ({ email, ...rest }: Onboarding) => {
          const contact: Record<string, unknown> = { address: (email as string).trim() };
          contact.self = contact;
          return { ...rest, contact };
        },
      ]),
    });
    const refusal = refusalOf(
      'the state of the process customer.onboarding: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
    );

    expect(check(nested)).toThrow(refusal);
    expect(check(cyclic)).toThrow(refusal);
  });

  it("lists the fields an upcast cannot read null in by name, whichever it marks", () => {
    const careless = aggregatesOf({
      customer: onboardingOf(
        [
          ({ email, phone, ...rest }: Onboarding & { readonly phone: string | null }) => ({
            ...rest,
            contact: (email as string).trim(),
            phone: (phone as string).trim(),
          }),
        ],
        ({ z, personal, person }) =>
          z.object({
            contact: personal(z.string()).nullable().default(null),
            phone: personal(z.string()).nullable().default(null),
            customerId: person(z.string()).nullable().default(null),
          }),
      ),
    });

    expect(check(careless)).toThrow(
      refusalOf(
        'the state of the process customer.onboarding: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
        'the state of the process customer.onboarding: its upcaster from version 1 throws when "phone" is null in a state stored in version 1',
      ),
    );
  });

  it("lists every process it refuses by its key", () => {
    const { onboarding } = onboardingOf([
      ({ email, ...rest }: Onboarding) => ({ ...rest, contact: (email as string).trim() }),
    ]).processes;
    const careless = aggregatesOf({
      customer: { ...aggregateOf({}, {}), processes: { welcome: onboarding, onboarding } },
    });

    expect(check(careless)).toThrow(
      refusalOf(
        'the state of the process customer.onboarding: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
        'the state of the process customer.welcome: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
      ),
    );
  });

  it("starts on an upcast that throws on whatever the start gives what it carries, which it cannot judge", () => {
    const checking = aggregatesOf({
      customer: onboardingOf([
        ({ email, ...rest }: Onboarding) => {
          if (typeof email !== "string") throw new TypeError("email is no text");
          return { ...rest, contact: email.trim() };
        },
      ]),
    });

    expect(check(checking)).not.toThrow();
  });

  it("starts upcasts that read null, and never probes a state nothing marks", () => {
    let runs = 0;
    const careful = aggregatesOf({
      customer: onboardingOf([
        ({ email, ...rest }: Onboarding) => ({ ...rest, contact: email?.trim() ?? null }),
      ]),
    });
    const unmarked = aggregatesOf({
      customer: onboardingOf(
        [
          (state: Onboarding) => {
            runs += 1;
            return state;
          },
        ],
        ({ z, notPersonal }) => z.object({ step: notPersonal(z.string()).default("new") }),
      ),
    });

    expect(check(careful)).not.toThrow();
    expect(check(unmarked)).not.toThrow();
    expect(runs).toBe(0);
  });

  it("refuses an upcast that cannot read null in a field a set the store recorded marks, though the state marks it no more, and starts one that reads it", () => {
    const domainOf = (domain: (email: string | null) => string | null) =>
      aggregatesOf({
        customer: onboardingOf(
          [({ email, ...rest }: Onboarding) => ({ ...rest, domain: domain(email) })],
          ({ z, notPersonal }) =>
            z.object({ domain: notPersonal(z.string()).nullable().default(null) }),
        ),
      });
    const careless = domainOf((email) => (email as string).split("@")[1] ?? null);
    const careful = domainOf((email) => email?.split("@")[1] ?? null);
    const recorded = [
      setOf(PROCESS_EVENTS.handled, ["email"], processAggregateType("customer.onboarding")),
    ];

    expect(check(careless)).not.toThrow();
    expect(check(withStoredMarks(careless, recorded))).toThrow(
      refusalOf(
        'the state of the process customer.onboarding: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
      ),
    );
    expect(check(withStoredMarks(careful, recorded))).not.toThrow();
  });

  it("hands the upcasts the context of a lifecycle event that carries the state", () => {
    const seen = new Set<string>();
    checkNullReads({
      aggregates: aggregatesOf({
        customer: onboardingOf([
          (state: Onboarding, context: UpcastContext) => {
            seen.add(context.type);
            return { ...state, contact: state.email };
          },
        ]),
      }),
    });

    expect([...seen].sort()).toEqual([
      "ProcessDeadlineReached",
      "ProcessHandled",
      "ProcessStarted",
      "ProcessTimedOut",
    ]);
  });
});
