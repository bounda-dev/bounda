import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AcceptedCategory } from "../../adapter/storage/accepted-declaration-store.ts";
import type { SealedValue, StoredPersonalKey } from "../../adapter/storage/personal-key-store.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import type { EventLineage } from "../../modules/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { createTestSealer, keysOver, newStoredKey, openedKey } from "../test-support.ts";
import { categoryOf, isSealed, seal, unseal } from "./crypto.ts";
import { addEnded, endedDigest } from "./ended-told.ts";
import type { PersonalMarks } from "./marks.ts";
import { commandPlaces, eventPlaces } from "./places.ts";
import {
  createResealKeys,
  marksFingerprint,
  needsUpcastRewrite,
  type OpenedReseal,
  planEventReseal,
  planPayloadReseal,
  planUpcastReseal,
  type ResealPlanOf,
  type SealedBefore,
  walkFingerprint,
} from "./resealing.ts";
import type { SealedAt } from "./sealed-place.ts";
import { marksSetFingerprint, NO_STORED_MARKS, storedMarksOf } from "./stored-marks.ts";

interface Marked {
  readonly events?: Readonly<Record<string, PersonalMarks | null>>;
  readonly commands?: Readonly<Record<string, PersonalMarks | null>>;
  readonly process?: PersonalMarks | null;
  // The names an event or a command had before, oldest first, and those of the types merged into
  // an event, by its type.
  readonly formerly?: Readonly<Record<string, readonly string[]>>;
  readonly merged?: Readonly<Record<string, readonly string[]>>;
  readonly versions?: Readonly<Record<string, number>>;
}

// `CustomerRegistered`, retired, was `CustomerSignedUp`: each set recorded under the name given.
const retiredRenamed = (
  sets: readonly { readonly type: string; readonly marks: PersonalMarks | null }[],
) => {
  const { aggregates, processes } = runtimes({});
  const customer = aggregates.byName.customer as unknown as {
    retired: Set<string>;
    lineage: Map<string, EventLineage>;
  };
  customer.retired = new Set(["CustomerRegistered"]);
  const of = {
    type: "CustomerRegistered",
    retired: true,
    identity: "CustomerSignedUp",
    merged: false,
  };
  customer.lineage = new Map([
    ["CustomerSignedUp", of],
    ["CustomerRegistered", of],
  ]);
  return {
    aggregates: {
      ...aggregates,
      storedMarks: storedMarksOf(
        sets.map(({ type, marks }) => ({
          aggregateType: "customer",
          type,
          fingerprint: marksSetFingerprint(marks),
          marks,
          firstSeenAt: "2026-01-01T00:00:00.000Z",
          sealedThrough: null,
          begins: false,
        })),
        aggregates,
      ),
    },
    processes,
  };
};

const runtimes = ({
  events = {},
  commands = {},
  process = null,
  formerly = {},
  merged = {},
  versions = {},
}: Marked) => {
  const eventsByType = Object.fromEntries(
    Object.entries(events).map(([type, personal]) => [
      type,
      { type, personal, schemaVersion: versions[type] ?? 1 },
    ]),
  );
  const lineage = new Map(
    Object.keys(events).flatMap((type) => {
      const names = formerly[type] ?? [];
      const of = { type, retired: false, identity: names[0] ?? type, merged: false };
      return [
        ...[...names, type].map((name) => [name, of] as const),
        ...(merged[type] ?? []).map((name) => [name, { ...of, merged: true }] as const),
      ];
    }),
  );
  const commandRuntimes = Object.fromEntries(
    Object.entries(commands).map(([type, personal]) => [
      type,
      { type, personal, identity: formerly[type]?.[0] ?? type },
    ]),
  );
  const aggregates = {
    byName: {
      customer: {
        name: "customer",
        identity: "customer",
        eventsByType,
        retired: new Set(),
        retiredProcesses: new Set(),
        lineage,
        commands: commandRuntimes,
      },
    },
    retiredAggregates: [],
    storedStream: (type: string) => type,
    commandsByType: {},
    storedMarks: NO_STORED_MARKS,
    categories: new Set(["default"]),
  } as unknown as AggregatesRuntime;
  const onboarding = {
    name: "signup.onboarding",
    identity: "signup.onboarding",
    personal: process,
  };
  const processes = {
    all: [onboarding],
    retired: [],
    byName: { "signup.onboarding": onboarding },
  } as unknown as Pick<ProcessesRuntime, "all" | "retired" | "byName">;
  return { aggregates, processes };
};

const event = (overrides: Partial<StoredEvent>): StoredEvent => ({
  id: "e-1",
  aggregateType: "customer",
  aggregateId: "c-1",
  version: 1,
  position: 5,
  type: "CustomerRegistered",
  payload: {},
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: {
    correlationId: "c",
    causationId: "c",
    commandId: "c",
    depth: 0,
    schemaVersion: 1,
    system: false,
  },
  person: null,
  ...overrides,
});

// Where an event keeps a field, naming `c-1` unless told otherwise.
const inEvent = (field: string, overrides: Partial<StoredEvent> = {}): SealedAt =>
  eventPlaces({ storedStream: (type) => type }, event({ person: "c-1", ...overrides }))(field);

const byAggregate: PersonalMarks = { person: null, fields: ["email"], categories: {} };
const byField: PersonalMarks = { person: "customerId", fields: ["address"], categories: {} };

const categoriesIn = ({ sealing }: Pick<OpenedReseal<unknown>, "sealing">) => [
  ...new Set(sealing.map(({ category }) => category)),
];

const sealedWith = async <Value>(plan: ResealPlanOf<Value>) => {
  if (plan === null || plan === "unsealable") throw new Error(`no plan: ${String(plan)}`);
  const key = await openedKey(await newStoredKey());
  const opened = await plan.opened(async () => null);
  if (opened === null) throw new Error("nothing to seal");
  return {
    person: plan.person,
    categories: categoriesIn(opened),
    key,
    value: await opened.seal(() => key),
  };
};

const raise = (): never => {
  throw new Error("no value");
};

describe("walkFingerprint", () => {
  it("names the schema version of a marked event with upcasts too, which the marks alone do not", () => {
    const marks = { person: null, fields: ["email"], categories: {} };
    const versioned = (schemaVersion: number) => {
      const { aggregates, processes } = runtimes({ events: { CustomerRegistered: marks } });
      const customer = aggregates.byName.customer as unknown as {
        eventsByType: Record<string, object>;
      };
      customer.eventsByType.CustomerRegistered = {
        ...customer.eventsByType.CustomerRegistered,
        schemaVersion,
      };
      return { aggregates, processes };
    };
    expect(walkFingerprint(versioned(1))).toEqual(marksFingerprint(versioned(1)));
    expect(walkFingerprint(versioned(2))).not.toEqual(walkFingerprint(versioned(1)));
    expect(marksFingerprint(versioned(2))).toEqual(marksFingerprint(versioned(1)));
    expect(walkFingerprint(runtimes({ events: { CustomerRegistered: null } }))).toBeNull();
    expect(walkFingerprint(versioned(3))).not.toEqual(walkFingerprint(versioned(2)));
  });

  it("names the schema version of a marked command with upcasts too, which the marks alone do not", () => {
    const marks = { person: null, fields: ["email"], categories: {} };
    const versioned = (schemaVersion: number) => {
      const { aggregates, processes } = runtimes({ commands: { RemindCustomer: marks } });
      const customer = aggregates.byName.customer as unknown as {
        commands: Record<string, object>;
      };
      customer.commands.RemindCustomer = { ...customer.commands.RemindCustomer, schemaVersion };
      return { aggregates, processes };
    };
    expect(walkFingerprint(versioned(1))).toEqual(marksFingerprint(versioned(1)));
    expect(walkFingerprint(versioned(2))).not.toEqual(walkFingerprint(versioned(1)));
    expect(marksFingerprint(versioned(2))).toEqual(marksFingerprint(versioned(1)));
  });

  it("names an event at its first schema version by its marks alone, as a store that recorded it holds it", () => {
    expect(walkFingerprint(runtimes({ events: { CustomerRegistered: byAggregate } }))).toBe(
      "24cc3ab8d2deedf2",
    );
  });
});

describe("walkFingerprint of a merge", () => {
  it("names each type merged in apart, whatever order merged lists them in, and never a former name", () => {
    const marks: PersonalMarks = { person: null, fields: ["email"], categories: {} };
    const merging = (...names: readonly string[]) =>
      walkFingerprint(
        runtimes({
          events: { CustomerJoined: marks },
          formerly: { CustomerJoined: ["CustomerSignedUp"] },
          merged: { CustomerJoined: names },
        }),
      );
    expect(merging("CustomerZeta", "CustomerImported")).toEqual(
      merging("CustomerImported", "CustomerZeta"),
    );
    expect(merging("CustomerImported")).not.toEqual(merging("CustomerZeta"));
    expect(merging("CustomerImported", "CustomerZeta")).not.toEqual(
      merging("CustomerImportedCustomerZeta"),
    );
    const renamedTwice = walkFingerprint(
      runtimes({
        events: { CustomerJoined: marks },
        formerly: { CustomerJoined: ["CustomerSignedUp", "CustomerImported"] },
      }),
    );
    expect(merging("CustomerImported")).not.toEqual(renamedTwice);
  });

  it("names a type merged in beside the event it was merged into, never beside another", () => {
    const marks: PersonalMarks = { person: null, fields: ["email"], categories: {} };
    const mergedInto = (type: string) =>
      walkFingerprint(
        runtimes({
          events: { CustomerJoined: marks, CustomerLeft: marks },
          merged: { [type]: ["CustomerImported"] },
        }),
      );
    expect(mergedInto("CustomerJoined")).not.toEqual(mergedInto("CustomerLeft"));
  });
});

describe("marksFingerprint", () => {
  it("names a renamed event as its first name, so a rename keeps both fingerprints, the first and a later one, while a merge or a new upcast walks apart", () => {
    const marks: PersonalMarks = { person: null, fields: ["email"], categories: {} };
    const other: PersonalMarks = { person: null, fields: ["phone"], categories: {} };
    const before = runtimes({ events: { CustomerSignedUp: marks } });
    const renamed = runtimes({
      events: { CustomerRegistered: marks },
      formerly: { CustomerRegistered: ["CustomerSignedUp"] },
    });
    const twice = runtimes({
      events: { CustomerJoined: marks },
      formerly: { CustomerJoined: ["CustomerSignedUp", "CustomerRegistered"] },
    });
    for (const fingerprint of [marksFingerprint, walkFingerprint]) {
      expect(fingerprint(renamed)).toEqual(fingerprint(before));
      expect(fingerprint(twice)).toEqual(fingerprint(renamed));
    }
    const two = runtimes({ events: { CustomerSignedUp: marks, CustomerImported: other } });
    const merged = runtimes({
      events: { CustomerJoined: marks },
      formerly: { CustomerJoined: ["CustomerSignedUp"] },
      merged: { CustomerJoined: ["CustomerImported"] },
      versions: { CustomerJoined: 2 },
    });
    expect(marksFingerprint(merged)).not.toEqual(marksFingerprint(two));
    expect(walkFingerprint(merged)).not.toEqual(walkFingerprint(two));
    // A type that marked nothing, merged into one that does: code before the merge reads its
    // events in that type's versions, so it walks apart even though the marks name the same.
    const withUnmarked = runtimes({
      events: { CustomerSignedUp: marks, CustomerImported: null },
      versions: { CustomerSignedUp: 2 },
    });
    const mergedUnmarked = runtimes({
      events: { CustomerJoined: marks },
      formerly: { CustomerJoined: ["CustomerSignedUp"] },
      merged: { CustomerJoined: ["CustomerImported"] },
      versions: { CustomerJoined: 2 },
    });
    expect(marksFingerprint(mergedUnmarked)).toEqual(marksFingerprint(withUnmarked));
    expect(walkFingerprint(mergedUnmarked)).not.toEqual(walkFingerprint(withUnmarked));
    // Every type merged into a new name, which the event's identity then is: the marks name it
    // otherwise, as they name any new type.
    const mergedFresh = runtimes({
      events: { CustomerJoined: marks },
      merged: { CustomerJoined: ["CustomerSignedUp", "CustomerImported"] },
      versions: { CustomerJoined: 2 },
    });
    expect(marksFingerprint(mergedFresh)).not.toEqual(marksFingerprint(withUnmarked));
    expect(walkFingerprint(mergedFresh)).not.toEqual(walkFingerprint(withUnmarked));
    const reshaped = runtimes({
      events: { CustomerRegistered: marks },
      formerly: { CustomerRegistered: ["CustomerSignedUp"] },
      versions: { CustomerRegistered: 2 },
    });
    expect(marksFingerprint(reshaped)).toEqual(marksFingerprint(before));
    expect(walkFingerprint(reshaped)).not.toEqual(walkFingerprint(before));
  });

  it("names a renamed command as its first name, so a rename keeps the fingerprints", () => {
    const marks: PersonalMarks = { person: null, fields: ["email"], categories: {} };
    const before = runtimes({ commands: { RegisterCustomer: marks } });
    const renamed = runtimes({
      commands: { SignUpCustomer: marks },
      formerly: { SignUpCustomer: ["RegisterCustomer"] },
    });
    for (const fingerprint of [marksFingerprint, walkFingerprint]) {
      expect(fingerprint(renamed)).toEqual(fingerprint(before));
    }
    expect(marksFingerprint(runtimes({ commands: { SignUpCustomer: marks } }))).not.toEqual(
      marksFingerprint(before),
    );
  });

  it("is null when nothing is marked, and names each set of marks apart, whatever their order", () => {
    expect(marksFingerprint(runtimes({ events: { CustomerRegistered: null } }))).toBeNull();
    const one = marksFingerprint(
      runtimes({
        events: { CustomerRegistered: { person: null, fields: ["email", "name"], categories: {} } },
      }),
    );
    expect(one).toEqual(
      marksFingerprint(
        runtimes({
          events: {
            CustomerRegistered: { person: null, fields: ["name", "email"], categories: {} },
          },
        }),
      ),
    );
    const others = [
      runtimes({
        events: { CustomerRegistered: { person: null, fields: ["email"], categories: {} } },
      }),
      runtimes({
        events: { CustomerRegistered: { person: "email", fields: ["name"], categories: {} } },
      }),
      runtimes({
        commands: {
          CustomerRegistered: { person: null, fields: ["email", "name"], categories: {} },
        },
      }),
      runtimes({ process: { person: null, fields: ["email", "name"], categories: {} } }),
    ].map(marksFingerprint);
    expect(new Set([one, ...others]).size).toBe(5);
  });

  it("names what each mark belongs to, and is the same whatever order the registry lists them in", () => {
    const marks = { person: null, fields: ["email"], categories: {} };
    const fingerprintOf = (marked: Marked) => marksFingerprint(runtimes(marked));
    expect(fingerprintOf({ events: { A: marks, B: null } })).not.toEqual(
      fingerprintOf({ events: { A: null, B: marks } }),
    );
    expect(fingerprintOf({ commands: { A: marks, B: null } })).not.toEqual(
      fingerprintOf({ commands: { A: null, B: marks } }),
    );
    expect(
      fingerprintOf({ events: { A: marks, B: { person: "x", fields: [], categories: {} } } }),
    ).toEqual(
      fingerprintOf({ events: { B: { person: "x", fields: [], categories: {} }, A: marks } }),
    );
    const named = (name: string) =>
      marksFingerprint({
        aggregates: runtimes({}).aggregates,
        processes: {
          all: [{ name, identity: name, personal: marks }],
          retired: [],
        } as unknown as Pick<ProcessesRuntime, "all" | "retired">,
      });
    expect(named("a.one")).not.toEqual(named("a.two"));
  });

  it("is the same once an aggregate or a process is renamed, naming each by its identity", () => {
    const marks = { person: null, fields: ["email"], categories: {} };
    const { aggregates, processes } = runtimes({
      events: { CustomerRegistered: marks },
      commands: { RegisterCustomer: marks },
      process: marks,
    });
    const customer = aggregates.byName.customer as AggregatesRuntime["byName"][string];
    const [onboarding] = processes.all;
    for (const fingerprint of [marksFingerprint, walkFingerprint]) {
      const renamed = fingerprint({
        aggregates: { ...aggregates, byName: { client: { ...customer, name: "client" } } },
        processes: {
          all: [{ ...onboarding, name: "signup.welcome" }],
          retired: [],
        } as unknown as Pick<ProcessesRuntime, "all" | "retired">,
      });
      expect(renamed).toEqual(fingerprint({ aggregates, processes }));
      expect(
        fingerprint({
          aggregates: { ...aggregates, byName: { client: { ...customer, identity: "client" } } },
          processes,
        }),
      ).not.toEqual(renamed);
    }
  });

  it("names the state of a retired process, and the types and processes of a retired aggregate, by every set the store recorded for them, under their identity", () => {
    const marks = { person: null, fields: ["email"], categories: {} };
    const { aggregates } = runtimes({});
    const set = (aggregateType: string, type: string) => ({
      aggregateType,
      type,
      fingerprint: marksSetFingerprint(marks),
      marks,
      firstSeenAt: "2026-01-01T00:00:00.000Z",
      sealedThrough: null,
      begins: false,
    });
    const customer = aggregates.byName.customer as AggregatesRuntime["byName"][string];
    // `customer` retired its process `onboarding`, renamed from `welcome`, and the app retired
    // `lead`, which `prospect` was renamed to before.
    const retiring = (
      lead: string,
      sets: readonly ReturnType<typeof set>[],
    ): Parameters<typeof marksFingerprint>[0] => {
      const runtime = {
        ...aggregates,
        byName: { customer: { ...customer, retiredProcesses: new Set(["onboarding"]) } },
        retiredAggregates: [{ name: lead, identity: "prospect", formerly: ["prospect"] }],
      };
      return {
        aggregates: { ...runtime, storedMarks: storedMarksOf(sets, runtime) },
        processes: {
          all: [],
          retired: [
            {
              name: "customer.onboarding",
              aggregate: "customer",
              key: "onboarding",
              identity: "customer.welcome",
              formerly: ["welcome"],
            },
          ],
        },
      };
    };
    const none = marksFingerprint(retiring("lead", []));
    const onboarding = marksFingerprint(
      retiring("lead", [set("process:customer.onboarding", "ProcessHandled")]),
    );
    const lead = (name: string) =>
      marksFingerprint(
        retiring(name, [
          set(name, "LeadCaptured"),
          set(`process:${name}.nurture`, "ProcessStarted"),
          set(`process:${name}.nurture`, "ProcessCompleted"),
        ]),
      );
    expect(none).toBeNull();
    expect(onboarding).not.toBeNull();
    expect(lead("lead")).not.toBeNull();
    expect(new Set([onboarding, lead("lead")]).size).toBe(2);
    expect(lead("lead")).toEqual(lead("contact"));
    // Its process's state alone is named too.
    expect(
      marksFingerprint(retiring("lead", [set("process:lead.nurture", "ProcessStarted")])),
    ).not.toBeNull();
    expect(
      marksFingerprint(retiring("lead", [set("process:lead.nurture", "ProcessCompleted")])),
    ).toBeNull();
  });

  it("names a field of the default category as before categories, and one of another category apart", () => {
    const fingerprintOf = (categories: Readonly<Record<string, string>>) =>
      marksFingerprint(
        runtimes({
          events: { CustomerRegistered: { person: null, fields: ["email"], categories } },
        }),
      );
    expect(fingerprintOf({ email: "default" })).toEqual(fingerprintOf({}));
    expect(fingerprintOf({ email: "profile" })).not.toEqual(fingerprintOf({}));
    expect(fingerprintOf({ email: "profile" })).not.toEqual(fingerprintOf({ email: "billing" }));
  });
});

describe("planEventReseal", () => {
  const { aggregates, processes } = runtimes({
    events: { CustomerRegistered: byAggregate, OrderPlaced: byField, CustomerNoted: null },
    process: { person: "customerId", fields: ["email"], categories: {} },
  });
  const plan = (overrides: Partial<StoredEvent>) =>
    planEventReseal({ event: event(overrides), aggregates, processes });

  it("seals what a domain event holds in the clear under the person its marks name, who becomes its person", async () => {
    const { person, key, value } = await sealedWith(
      plan({ payload: { email: "ada@example.com", name: "Ada" } }),
    );
    expect(person).toBe("c-1");
    const { email, name } = value as { email: unknown; name: unknown };
    expect(name).toBe("Ada");
    expect(isSealed(email)).toBe(true);
    expect(await unseal({ key, sealed: email as never, ...inEvent("email") })).toBe(
      "ada@example.com",
    );

    const ordered = await sealedWith(
      plan({ type: "OrderPlaced", payload: { customerId: 7, address: "Bilbao" } }),
    );
    expect(ordered.person).toBe("7");
  });

  it("names the categories of the values in the clear, and seals each under its category's key", async () => {
    const marks: PersonalMarks = {
      person: null,
      fields: ["email", "phone", "address"],
      categories: { phone: "profile", address: "profile" },
    };
    const planned = planEventReseal({
      event: event({ payload: { email: "a", phone: "1", address: null } }),
      aggregates: runtimes({ events: { CustomerRegistered: marks } }).aggregates,
      processes,
    });
    if (planned === null || planned === "unsealable") throw new Error("no plan");
    const opened = await planned.opened(async () => null);
    expect(opened && categoriesIn(opened)).toEqual(["default", "profile"]);
    const keys = {
      default: await openedKey(await newStoredKey()),
      profile: await openedKey(await newStoredKey()),
    };
    const value = (await opened?.seal((field) =>
      field === "email" ? keys.default : keys.profile,
    )) as Record<string, { $personal: { category?: string; key: string } }>;
    expect(value.email?.$personal).not.toHaveProperty("category");
    expect(value.email?.$personal.key).toBe(keys.default.fingerprint);
    expect(value.phone?.$personal).toMatchObject({
      category: "profile",
      key: keys.profile.fingerprint,
    });
    expect(
      await unseal({ key: keys.profile, sealed: value.phone as never, ...inEvent("phone") }),
    ).toBe("1");
  });

  it("keeps what is sealed already and seals the rest, and seals a null as the event store does", async () => {
    const key = await openedKey(await newStoredKey());
    const address = await seal({
      place: inEvent("address").place,
      key,
      person: "c-2",
      category: "default",
      value: "Bilbao",
    });
    const partly = planEventReseal({
      event: event({ payload: { email: null }, person: null }),
      aggregates: runtimes({
        events: {
          CustomerRegistered: { person: null, fields: ["email", "address"], categories: {} },
        },
      }).aggregates,
      processes,
    });
    const { value } = await sealedWith(partly);
    expect(isSealed((value as { email: unknown }).email)).toBe(true);
    const kept = await sealedWith(
      planEventReseal({
        event: event({ payload: { email: "a", address }, person: "c-1" }),
        aggregates: runtimes({
          events: {
            CustomerRegistered: { person: null, fields: ["email", "address"], categories: {} },
          },
        }).aggregates,
        processes,
      }),
    );
    expect((kept.value as { address: unknown }).address).toEqual(address);
  });

  it("names the person of an event with nothing in the clear that names nobody yet, and leaves the rest alone", async () => {
    const named = await sealedWith(plan({ payload: { name: "Ada" } }));
    expect(named).toMatchObject({ person: "c-1", value: { name: "Ada" } });
    expect(plan({ payload: { name: "Ada" }, person: "c-1" })).toBeNull();
    expect(plan({ type: "CustomerNoted", payload: { email: "a" } })).toBeNull();
    expect(plan({ type: "Unknown", payload: { email: "a" } })).toBeNull();
    expect(plan({ aggregateType: "unknown", payload: { email: "a" } })).toBeNull();
    expect(plan({ payload: "not an object" })).toBeNull();
    expect(plan({ type: "OrderPlaced", payload: { customerId: "" } })).toBeNull();
  });

  it("leaves unsealable what names nobody to seal it under, or another person than the event", () => {
    expect(plan({ type: "OrderPlaced", payload: { customerId: "", address: "Bilbao" } })).toBe(
      "unsealable",
    );
    expect(plan({ type: "OrderPlaced", payload: { address: "Bilbao" } })).toBe("unsealable");
    expect(plan({ payload: { email: "a" }, person: "c-9" })).toBe("unsealable");
    expect(plan({ payload: { name: "Ada" }, person: "c-9" })).toBeNull();
  });

  it("seals the state a process lifecycle event carries under whom it names", async () => {
    const lifecycle = (state: unknown, person: string | null = null) =>
      planEventReseal({
        event: event({
          aggregateType: "process:signup.onboarding",
          aggregateId: "s-1",
          type: "ProcessHandled",
          payload: { step: "x", state },
          person,
        }),
        aggregates,
        processes,
      });
    const { person, value } = await sealedWith(
      lifecycle({ customerId: "c-1", email: "ada@example.com", nudges: 1 }),
    );
    expect(person).toBe("c-1");
    const { state, step } = value as { state: Record<string, unknown>; step: string };
    expect(step).toBe("x");
    expect(state.nudges).toBe(1);
    expect(isSealed(state.email)).toBe(true);
    expect(lifecycle({ customerId: null, email: null })).toBeNull();
    expect(lifecycle({ customerId: null, email: "ada@example.com" })).toBe("unsealable");
    expect(lifecycle({ customerId: "c-1", email: null }, "c-1")).toBeNull();
    expect(lifecycle({ customerId: "c-1" }, "c-1")).toBeNull();
    expect(
      planEventReseal({
        event: event({
          aggregateType: "process:unknown.process",
          type: "ProcessHandled",
          payload: { state: { email: "a" } },
        }),
        aggregates,
        processes,
      }),
    ).toBeNull();
    expect(
      planEventReseal({
        event: event({
          aggregateType: "process:signup.onboarding",
          type: "ProcessCompleted",
          payload: { reason: "completed" },
        }),
        aggregates,
        processes,
      }),
    ).toBeNull();
    const byInstance = runtimes({ process: { person: null, fields: ["email"], categories: {} } });
    const instance = await sealedWith(
      planEventReseal({
        event: event({
          aggregateType: "process:signup.onboarding",
          aggregateId: "s-1",
          type: "ProcessStarted",
          payload: { state: { email: "a" } },
        }),
        ...byInstance,
      }),
    );
    expect(instance.person).toBe("s-1");
  });

  it("seals anew under its category's key a value the state of a process lifecycle event holds sealed under another", async () => {
    const key = await openedKey(await newStoredKey());
    const handled = {
      aggregateType: "process:signup.onboarding",
      aggregateId: "s-1",
      type: "ProcessHandled",
    };
    const at = inEvent("email", handled);
    const { place } = at;
    const email = await seal({ place, key, person: "c-1", category: "default", value: "a@b.c" });
    const planned = planEventReseal({
      event: event({
        ...handled,
        payload: { step: "x", state: { customerId: "c-1", email } },
        person: "c-1",
      }),
      ...runtimes({
        process: { person: "customerId", fields: ["email"], categories: { email: "profile" } },
      }),
    });
    if (planned === null || planned === "unsealable") throw new Error("no plan");
    const opened = await planned.opened(async (sealed, at) => ({
      value: await unseal({ key, sealed, ...at }),
      key,
    }));
    if (opened === null) throw new Error("nothing to seal");
    expect(opened).toMatchObject({
      sealing: [{ field: "email", category: "profile", from: [key.fingerprint] }],
    });
    const { state } = (await opened.seal(() => key)) as { state: Record<string, unknown> };
    expect(state.email).toMatchObject({ $personal: { category: "profile", before: ["default"] } });
    expect(await unseal({ key, sealed: state.email as never, ...at })).toBe("a@b.c");
  });
});

describe("planEventReseal in a copy restored", () => {
  const marks: PersonalMarks = {
    person: "customerId",
    fields: ["email", "name"],
    categories: { email: "profile", name: "profile" },
  };
  // A domain event's payload, and the state a process's lifecycle event carries.
  const kinds = [
    ["event", {}, (fields: object) => fields, runtimes({ events: { CustomerRegistered: marks } })],
    [
      "process's state",
      { aggregateType: "process:signup.onboarding", aggregateId: "s-1", type: "ProcessHandled" },
      (fields: object) => ({ state: fields }),
      runtimes({ process: marks }),
    ],
  ] as const;

  describe.each(kinds)("of a %s", (_kind, stored, holding, runtime) => {
    const planOf = (fields: object, person: string | null) =>
      planEventReseal({
        event: event({ ...stored, payload: holding(fields), person }),
        ...runtime,
        clearIn: () => "profile",
      });

    it("plans nothing when it holds nothing in the clear, whomever it names", () => {
      expect(planOf({ customerId: "c-1" }, null)).toBeNull();
    });

    it("seals what it holds in the clear and moves no value sealed already", async () => {
      const key = await openedKey(await newStoredKey());
      const { place } = inEvent("email", stored);
      const email = await seal({ place, key, person: "c-1", category: "default", value: "a@b.c" });
      const planned = planOf({ customerId: "c-1", email, name: "Ada" }, "c-1");
      if (planned === null || planned === "unsealable") throw new Error("no plan");
      const opened = await planned.opened(async (sealed, where) => ({
        value: await unseal({ key, sealed, ...where }),
        key,
      }));
      expect(opened?.sealing.map(({ field }) => field)).toEqual(["name"]);
    });
  });
});

describe("planPayloadReseal", () => {
  const places = commandPlaces({
    dedupeKey: "command:c",
    type: "NameCustomer",
    aggregateId: "c-1",
    persons: [{ person: "c-1" }],
  });

  it("seals a command's marked fields in the clear under whom its marks name", async () => {
    const { person, value } = await sealedWith(
      planPayloadReseal({
        places,
        marks: byField,
        payload: { customerId: "c-2", address: "Bilbao" },
        aggregateId: "o-1",
      }),
    );
    expect(person).toBe("c-2");
    expect(isSealed(value.address)).toBe(true);
    expect(value.customerId).toBe("c-2");
    const byId = await sealedWith(
      planPayloadReseal({
        places,
        marks: byAggregate,
        payload: { email: "a" },
        aggregateId: "c-1",
      }),
    );
    expect(byId).toMatchObject({ person: "c-1", categories: ["default"] });
    const categorized = await sealedWith(
      planPayloadReseal({
        places,
        marks: { ...byAggregate, categories: { email: "profile" } },
        payload: { email: "a" },
        aggregateId: "c-1",
      }),
    );
    expect(categorized.categories).toEqual(["profile"]);
    expect(categorized.value.email).toMatchObject({ $personal: { category: "profile" } });
  });

  it("has nothing to seal without a value in the clear, and nobody to seal under without a person", () => {
    expect(
      planPayloadReseal({ places, marks: null, payload: { email: "a" }, aggregateId: "c-1" }),
    ).toBeNull();
    expect(
      planPayloadReseal({ places, marks: byAggregate, payload: 1, aggregateId: "c-1" }),
    ).toBeNull();
    expect(
      planPayloadReseal({ places, marks: byAggregate, payload: {}, aggregateId: "c-1" }),
    ).toBeNull();
    expect(
      planPayloadReseal({
        places,
        marks: byField,
        payload: { address: "Bilbao" },
        aggregateId: "o-1",
      }),
    ).toBe("unsealable");
  });

  it("moves to its field's category only a value sealed for the person it names, and has nothing to write when no key opens it", async () => {
    const key = await openedKey(await newStoredKey());
    const marks: PersonalMarks = {
      person: null,
      fields: ["nickname"],
      categories: { nickname: "profile" },
    };
    const sealedFor = (person: string) =>
      seal({ place: places("nickname").place, key, person, category: "default", value: "Ada" });
    expect(
      planPayloadReseal({
        places,
        marks,
        payload: { nickname: await sealedFor("c-2") },
        aggregateId: "c-1",
      }),
    ).toBeNull();
    const nickname = await sealedFor("c-1");
    const payload = planPayloadReseal({ places, marks, payload: { nickname }, aggregateId: "c-1" });
    if (payload === null || payload === "unsealable") throw new Error("no plan");
    expect(await payload.opened(async () => null)).toBeNull();
    const named = planEventReseal({
      event: event({ payload: { nickname }, person: "c-1" }),
      ...runtimes({ events: { CustomerRegistered: marks } }),
    });
    if (named === null || named === "unsealable") throw new Error("no plan");
    expect(await named.opened(async () => null)).toBeNull();
  });
});

describe("createResealKeys", () => {
  const forgotten = (person: string, version: number, payload: object = {}) => ({
    id: `forgotten-${person}-${version}`,
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: person,
    version,
    type: PERSONAL_DATA_FORGOTTEN_EVENT,
    payload: { personId: person, ...payload },
    timestamp: "2026-01-02T00:00:00.000Z",
    metadata: {
      correlationId: "c",
      causationId: "c",
      commandId: "c",
      depth: 0,
      schemaVersion: 1,
      system: true,
    },
    person,
  });

  const setup = async () => {
    const storage = await memory().createStorage();
    for (let position = 1; position <= 3; position += 1) {
      await storage.eventStore.append({
        aggregateType: "filler",
        aggregateId: String(position),
        expectedVersion: 0,
        events: [
          {
            ...forgotten("x", 1),
            id: `f-${position}`,
            aggregateType: "filler",
            aggregateId: String(position),
          },
        ],
      });
    }
    // Forgotten at position 4, after the events at 1 to 3, by a forgetting from before categories.
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "gone",
      expectedVersion: 0,
      events: [forgotten("gone", 1)],
    });
    const back = await storage.personalKeys.add("back", "default", await newStoredKey());
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "back",
      expectedVersion: 0,
      events: [forgotten("back", 1)],
    });
    // A restriction after the forgetting is no forgetting.
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "back",
      expectedVersion: 1,
      events: [{ ...forgotten("back", 2), type: "ProcessingRestricted", id: "restricted-back" }],
    });
    const kept = await storage.personalKeys.add("kept", "default", await newStoredKey());
    const keys = createResealKeys({ transaction: storage, keys: keysOver(storage.personalKeys) });
    return { storage, keys, back, kept };
  };

  it("reads each person's key once a transaction, however many values it seals", async () => {
    const { storage, kept } = await setup();
    const reads: string[] = [];
    const counted = keysOver({
      ...storage.personalKeys,
      get: (person: string, category: string) => {
        reads.push(`get ${person}`);
        return storage.personalKeys.get(person, category);
      },
      list: (person: string) => {
        reads.push(`list ${person}`);
        return storage.personalKeys.list(person);
      },
    });
    const keys = createResealKeys({ transaction: storage, keys: counted });
    for (const at of [null, "2026-01-01T00:00:00.000Z"]) {
      expect(await keys.payload("kept", "default", at)).toMatchObject({
        key: { fingerprint: kept.fingerprint },
      });
    }
    expect(await keys.errorText("kept", "2026-01-01T00:00:00.000Z")).toMatchObject({
      discarded: false,
    });
    expect(reads).toEqual(["get kept", "list kept"]);
  });

  it("creates a key only for a person who holds none, and reads it from the store no more", async () => {
    const { storage, kept } = await setup();
    const calls: string[] = [];
    const counted = keysOver({
      ...storage.personalKeys,
      get: (person: string, category: string) => {
        calls.push(`get ${person}`);
        return storage.personalKeys.get(person, category);
      },
      add: (person, category, key) => {
        calls.push(`add ${person}`);
        return storage.personalKeys.add(person, category, key);
      },
    });
    const keys = createResealKeys({ transaction: storage, keys: counted });
    expect((await keys.event("kept", "default", 1)).key.fingerprint).toBe(kept.fingerprint);
    const fresh = await keys.event("new", "default", 1);
    expect((await keys.event("new", "default", 2)).key).toBe(fresh.key);
    expect(calls).toEqual(["get kept", "get new", "add new"]);
  });

  it("discards a key for what an event held of a person forgotten after it, and creates one otherwise", async () => {
    const { storage, keys, back } = await setup();
    expect(await keys.event("gone", "default", 3)).toMatchObject({ discarded: true });
    expect(await storage.personalKeys.list("gone")).toEqual([]);
    const again = await keys.event("gone", "default", 3);
    expect(again.key).toBe((await keys.event("gone", "default", 1)).key);
    expect(await keys.event("back", "default", 4)).toMatchObject({ discarded: true });
    expect(await keys.event("back", "default", 6)).toMatchObject({
      discarded: false,
      key: { fingerprint: back.fingerprint },
    });
    const fresh = await keys.event("new", "default", 1);
    expect(fresh.discarded).toBe(false);
    expect((await storage.personalKeys.get("new", "default"))?.fingerprint).toBe(
      fresh.key.fingerprint,
    );
    expect((await keys.event("new", "default", 2)).key.fingerprint).toBe(fresh.key.fingerprint);
  });

  it("discards a key only for the categories a forgetting covered, and reads what it retained under the key it kept", async () => {
    const { storage } = await setup();
    const held = await storage.personalKeys.add("ana", "default", await newStoredKey());
    const invoices = await storage.personalKeys.add("ana", "invoices", await newStoredKey());
    await storage.personalKeys.retain("ana", invoices.fingerprint, {
      since: "2026-01-02T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "ana",
      expectedVersion: 0,
      events: [
        forgotten("ana", 1, {
          whole: false,
          categories: ["profile"],
          retained: ["invoices"],
          expired: [],
        }),
      ],
    });
    const keys = createResealKeys({ transaction: storage, keys: keysOver(storage.personalKeys) });
    expect(await keys.event("ana", "profile", 3)).toMatchObject({ discarded: true });
    expect(await keys.event("ana", "default", 3)).toMatchObject({
      discarded: false,
      key: { fingerprint: held.fingerprint },
    });
    expect(await keys.event("ana", "invoices", 3)).toMatchObject({
      discarded: false,
      key: { fingerprint: invoices.fingerprint },
    });
    expect(await keys.event("ana", "profile", 9)).toMatchObject({ discarded: false });
    expect(await storage.personalKeys.get("ana", "profile")).not.toBeNull();
    expect(await keys.payload("ana", "invoices", "2026-01-01T00:00:00.000Z")).toMatchObject({
      discarded: true,
    });
  });

  // Forgettings of a person one after another, and how to keep a key of theirs, by default a
  // moment after the forgetting that names it was asked for.
  const forgettings = async (person: string) => {
    const { storage } = await setup();
    let version = 0;
    return {
      storage,
      reseal: () =>
        createResealKeys({ transaction: storage, keys: keysOver(storage.personalKeys) }),
      keep: async (category: string, since = "2026-01-02T00:00:00.250Z") => {
        const key = await storage.personalKeys.add(person, category, await newStoredKey());
        await storage.personalKeys.retain(person, key.fingerprint, { since, lastActiveAt: since });
        return key;
      },
      // Resolves to its position.
      forget: async (payload: object, timestamp?: string): Promise<number> => {
        version += 1;
        const { events } = await storage.eventStore.append({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: person,
          expectedVersion: version - 1,
          events: [
            {
              ...forgotten(person, version, {
                whole: false,
                categories: [],
                retained: [],
                expired: [],
                ...payload,
              }),
              ...(timestamp === undefined ? {} : { timestamp }),
            },
          ],
        });
        return events[0]?.position ?? 0;
      },
    };
  };

  it("reads what a forgetting retained under the key it names, whenever it was kept, and discards it once that key is gone", async () => {
    const { storage, reseal, keep, forget } = await forgettings("bo");
    // The later one kept its key first, as a clock set back leaves them.
    const first = await keep("invoices", "2026-03-01T00:00:00.000Z");
    const second = await keep("invoices", "2026-02-01T00:00:00.000Z");
    const other = await keep("profile");
    await storage.personalKeys.add("bo", "invoices", await newStoredKey());
    const at = await forget({
      retained: ["invoices", "profile"],
      fingerprints: [other.fingerprint, first.fingerprint],
    });
    await forget({ retained: ["invoices"], fingerprints: [second.fingerprint] });
    expect(await reseal().event("bo", "invoices", at - 1)).toMatchObject({
      discarded: false,
      key: { fingerprint: first.fingerprint, retained: true },
    });
    expect(await reseal().event("bo", "invoices", at)).toMatchObject({
      discarded: false,
      key: { fingerprint: second.fingerprint, retained: true },
    });
    await storage.personalKeys.remove("bo", first.fingerprint);
    expect(await reseal().event("bo", "invoices", at - 1)).toMatchObject({ discarded: true });
  });

  it("reads what a forgetting retained under the key a reseal has replaced the one it names by", async () => {
    const { storage, reseal, keep, forget } = await forgettings("ro");
    const first = await keep("invoices");
    const at = await forget({ retained: ["invoices"], fingerprints: [first.fingerprint] });
    const second = await keep("invoices", "2026-02-01T00:00:00.000Z");
    await forget({ retained: ["invoices"], fingerprints: [second.fingerprint] });
    const replace = async (from: StoredPersonalKey) => {
      const fresh = await newStoredKey();
      await storage.transact((transaction) =>
        transaction.personalKeys.supersede("ro", from, {
          ...fresh,
          at: "2026-03-01T00:00:00.000Z",
        }),
      );
      return fresh;
    };
    const firstReplaced = await replace(first);
    const under = async (position: number) =>
      (await reseal().event("ro", "invoices", position)).key;
    expect(await under(at - 1)).toMatchObject({
      fingerprint: firstReplaced.fingerprint,
      retained: true,
    });
    expect(await under(at)).toMatchObject({ fingerprint: second.fingerprint });
    // Both replaced, no forgetting names either.
    const secondReplaced = await replace(second);
    expect(await under(at - 1)).toMatchObject({ fingerprint: firstReplaced.fingerprint });
    expect(await under(at)).toMatchObject({ fingerprint: secondReplaced.fingerprint });
  });

  it("asks what a kept key replaced only when no forgetting names it, once a transaction", async () => {
    const { storage, keep, forget } = await forgettings("ro");
    const named = await keep("invoices");
    const at = await forget({ retained: ["invoices"], fingerprints: [named.fingerprint] });
    const first = await keep("profile");
    await forget({ retained: ["profile"], fingerprints: [first.fingerprint] });
    await forget({ retained: ["profile"], fingerprints: [] });
    const replacing = { ...(await newStoredKey()), at: "2026-03-01T00:00:00.000Z" };
    await storage.transact((transaction) =>
      transaction.personalKeys.supersede("ro", first, replacing),
    );
    const asked: (readonly string[])[] = [];
    const keys = createResealKeys({
      transaction: storage,
      keys: keysOver({
        ...storage.personalKeys,
        predecessors: async (person: string, fingerprints: readonly string[]) => {
          asked.push(fingerprints);
          return storage.personalKeys.predecessors(person, fingerprints);
        },
      }),
    });
    for (const category of ["invoices", "profile", "invoices", "profile"]) {
      expect(await keys.event("ro", category, at - 1)).toMatchObject({ discarded: false });
    }
    expect(asked).toEqual([[replacing.fingerprint]]);
  });

  it("reads what a forgetting left retained, the person holding no key in force of it, under the one an earlier forgetting names", async () => {
    const { reseal, keep, forget } = await forgettings("jo");
    const standing = await keep("invoices");
    const at = await forget({ retained: ["invoices"], fingerprints: [standing.fingerprint] });
    await forget({ whole: true, retained: ["invoices"], fingerprints: ["gone"] });
    const later = await keep("invoices", "2026-02-01T00:00:00.000Z");
    await forget({ retained: ["invoices"], fingerprints: [later.fingerprint] });
    expect(await reseal().event("jo", "invoices", at)).toMatchObject({
      discarded: false,
      key: { fingerprint: standing.fingerprint },
    });
  });

  it("takes, of two keys of a category no forgetting names, retained at the same instant, the one the store lists last", async () => {
    const { storage } = await setup();
    const since = "2026-01-02T00:00:00.250Z";
    for (let kept = 0; kept < 2; kept += 1) {
      const key = await storage.personalKeys.add("ty", "invoices", await newStoredKey());
      await storage.personalKeys.retain("ty", key.fingerprint, { since, lastActiveAt: since });
    }
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "ty",
      expectedVersion: 0,
      events: [
        forgotten("ty", 1, { whole: false, categories: [], retained: ["invoices"], expired: [] }),
      ],
    });
    const stored = await storage.personalKeys.list("ty");
    for (const listed of [stored, stored.toReversed()]) {
      const keys = createResealKeys({
        transaction: storage,
        keys: keysOver({ ...storage.personalKeys, list: async () => listed }),
      });
      expect(await keys.event("ty", "invoices", 3)).toMatchObject({
        discarded: false,
        key: { fingerprint: listed[1]?.key.fingerprint, retained: true },
      });
    }
  });

  describe("for a value that was sealed", () => {
    const SINCE = "2026-01-02T00:00:00.250Z";
    // The forgettings the tests record are asked on the 2nd of January.
    const EARLIER = "2026-01-01T00:00:00.000Z";
    const LATER = "2026-01-03T00:00:00.000Z";

    it("keeps it in force when its key is, and kept as its key is, whatever was forgotten of the category before it was the field's", async () => {
      const { storage, reseal, keep, forget } = await forgettings("mo");
      const inForce = await storage.personalKeys.add("mo", "records", await newStoredKey());
      const kept = await keep("invoices");
      await forget({ categories: ["books"] });
      const now = reseal();
      for (const acceptedAt of [LATER, null]) {
        const before = { from: [inForce.fingerprint], acceptedAt };
        const event = await now.event("mo", "books", 1, before);
        expect(event).toMatchObject({ discarded: false });
        expect(event.key).not.toHaveProperty("retained", true);
        expect(await now.payload("mo", "books", null, before)).toEqual(event);
      }
      const moved = await now.event("mo", "books", 1, {
        from: [kept.fingerprint],
        acceptedAt: LATER,
      });
      expect(moved).toMatchObject({ discarded: false, key: { retained: true } });
      const keys = (await storage.personalKeys.list("mo")).filter(
        (one) => one.category === "books",
      );
      expect(keys).toHaveLength(2);
      expect(keys).toContainEqual(
        expect.objectContaining({ retainedSince: SINCE, lastActiveAt: SINCE }),
      );
      // Another transaction finds the key made by this one.
      expect(
        (await reseal().event("mo", "books", 1, { from: [kept.fingerprint], acceptedAt: LATER }))
          .key.fingerprint,
      ).toBe(moved.key.fingerprint);
    });

    it("goes by the first forgetting of the category asked since the field is there and the record was written, when its key is in force", async () => {
      const { storage, reseal, keep, forget } = await forgettings("mo");
      const from = [
        (await storage.personalKeys.add("mo", "records", await newStoredKey())).fingerprint,
      ];
      const books = await keep("books");
      const at = await forget({ retained: ["books"], fingerprints: [books.fingerprint] });
      await forget({ categories: ["books"] });
      const before = { from, acceptedAt: EARLIER };
      expect(await reseal().event("mo", "books", at - 1, before)).toMatchObject({
        discarded: false,
        key: { fingerprint: books.fingerprint, retained: true },
      });
      expect(await reseal().event("mo", "books", at, before)).toMatchObject({ discarded: true });
      expect(await reseal().event("mo", "books", at + 1, before)).toMatchObject({
        discarded: false,
      });
      expect(await reseal().payload("mo", "books", LATER, before)).toMatchObject({
        discarded: false,
      });
      expect(await reseal().payload("mo", "books", EARLIER, before)).toMatchObject({
        key: { fingerprint: books.fingerprint },
      });
    });

    it("ends what is kept only with an objection to the category that did not keep it", async () => {
      for (const [reason, names, discarded] of [
        ["requested", [], false],
        ["objection", [], true],
        ["objection", ["it"], false],
      ] as const) {
        const { reseal, keep, forget } = await forgettings("mo");
        const kept = await keep("records");
        await forget({
          reason,
          categories: ["books"],
          fingerprints: names.map(() => kept.fingerprint),
        });
        expect(
          await reseal().event("mo", "books", 1, {
            from: [kept.fingerprint],
            acceptedAt: EARLIER,
          }),
        ).toMatchObject({ discarded });
      }
    });

    it("keeps what a category the law keeps would have kept of a forgetting asked before the value was there", async () => {
      const rule = {
        retention: null,
        survivesRequest: true,
        survivesObjection: false,
        survivesTenant: true,
        acceptedAt: EARLIER,
      };
      // What the forgetting did, the rule of the category, and what becomes of a value in force,
      // and of one already kept.
      for (const [forgetting, ruling, inForce, kept] of [
        [{}, rule, "kept", "kept"],
        [{ whole: true }, rule, "kept", "kept"],
        [{ reason: "retention", whole: true }, rule, "kept", "kept"],
        [{ reason: "retention" }, rule, "gone", "kept"],
        [{ reason: "objection" }, rule, "gone", "gone"],
        [{ reason: "objection" }, { ...rule, survivesObjection: true }, "kept", "kept"],
        [{}, { ...rule, survivesRequest: false }, "gone", "kept"],
        // The category kept nothing yet when it was asked for.
        [{}, { ...rule, acceptedAt: LATER }, "gone", "kept"],
        [{}, undefined, "gone", "kept"],
      ] as const) {
        const { storage, reseal, keep, forget } = await forgettings("mo");
        const held = await storage.personalKeys.add("mo", "records", await newStoredKey());
        const left = await keep("invoices");
        await forget({ reason: "requested", categories: ["books"], ...forgetting });
        const became = async (fingerprint: string) => {
          const { key, discarded } = await reseal().event("mo", "books", 1, {
            from: [fingerprint],
            acceptedAt: EARLIER,
            ...(ruling === undefined ? {} : { rule: ruling }),
          });
          return discarded ? "gone" : key.retained === true ? "kept" : "in force";
        };
        expect([await became(held.fingerprint), await became(left.fingerprint)]).toEqual([
          inForce,
          kept,
        ]);
      }
    });

    it("ends with a later objection what an earlier request would have kept", async () => {
      const { storage, reseal, forget } = await forgettings("mo");
      const held = await storage.personalKeys.add("mo", "records", await newStoredKey());
      await forget({ reason: "requested", categories: ["books"] });
      await forget({ reason: "objection", categories: ["books"] });
      const rule = {
        retention: null,
        survivesRequest: true,
        survivesObjection: false,
        survivesTenant: true,
        acceptedAt: EARLIER,
      };
      expect(
        await reseal().event("mo", "books", 1, {
          from: [held.fingerprint],
          acceptedAt: EARLIER,
          rule,
        }),
      ).toMatchObject({ discarded: true });
    });

    it("keeps what is made of several no longer than the first of them to end, and discards a key once none of theirs is left", async () => {
      const { storage, reseal, keep } = await forgettings("mo");
      const inForce = await storage.personalKeys.add("mo", "default", await newStoredKey());
      const last = await keep("invoices", "2026-02-01T00:00:00.000Z");
      const first = await keep("records", "2026-01-15T00:00:00.000Z");
      for (const of of [
        [inForce, last, first],
        [first, last, inForce],
      ]) {
        const from = [...of.map(({ fingerprint }) => fingerprint), "gone"];
        expect(await reseal().event("mo", "books", 1, { from, acceptedAt: null })).toMatchObject({
          discarded: false,
          key: { retained: true },
        });
      }
      expect(
        (await storage.personalKeys.list("mo")).filter(({ category }) => category === "books"),
      ).toMatchObject([{ lastActiveAt: "2026-01-15T00:00:00.000Z" }]);
      expect(
        await reseal().event("mo", "books", 1, { from: ["gone"], acceptedAt: null }),
      ).toMatchObject({ discarded: true });
    });
  });

  it("goes by the first forgetting after the event to cover the category, not by a later one", async () => {
    const { storage, reseal, keep, forget } = await forgettings("di");
    const before = await forget({ categories: ["profile"] });
    const destroying = await forget({ categories: ["invoices"] });
    const kept = await keep("invoices");
    const keeping = await forget({ retained: ["invoices"], fingerprints: [kept.fingerprint] });
    await forget({ categories: ["invoices"] });
    expect(await reseal().event("di", "invoices", before)).toMatchObject({ discarded: true });
    for (const position of [destroying, keeping - 1]) {
      expect(await reseal().event("di", "invoices", position)).toMatchObject({
        discarded: false,
        key: { fingerprint: kept.fingerprint },
      });
    }
    expect(await reseal().event("di", "invoices", keeping)).toMatchObject({ discarded: true });
    expect(await storage.personalKeys.get("di", "invoices")).toBeNull();
  });

  describe("for a value in the clear that a database took to another category since", () => {
    const day = (of: number): string => `2026-01-0${of}T00:00:00.000Z`;
    const until =
      (left: string) =>
      (asked: string): string =>
        asked < left ? "profile" : "invoices";

    // What each of an event and a payload written then is sealed under, `was` telling where it was.
    const chosen = async (
      { reseal }: Awaited<ReturnType<typeof forgettings>>,
      position: number,
      at: string | null,
      was?: (asked: string) => string | undefined,
    ) => [
      (await reseal().event("eve", "invoices", position, undefined, was)).discarded,
      (await reseal().payload("eve", "invoices", at, undefined, was)).discarded,
    ];

    it("discards a key when a forgetting since it was written forgot it where it was then", async () => {
      const person = await forgettings("eve");
      const position = await person.forget({ categories: ["profile"] }, day(3));
      expect(await chosen(person, position - 1, day(1), until(day(4)))).toEqual([true, true]);
      expect(await chosen(person, position - 1, null, until(day(4)))).toEqual([true, true]);
    });

    it("keeps it when that came before it was written, or once it had left, or nothing tells", async () => {
      const person = await forgettings("eve");
      const position = await person.forget({ categories: ["profile"] }, day(3));
      expect(await chosen(person, position, day(4), until(day(5)))).toEqual([false, false]);
      expect(await chosen(person, position - 1, day(1), until(day(2)))).toEqual([false, false]);
      expect(await chosen(person, position - 1, day(1), () => undefined)).toEqual([false, false]);
      expect(await chosen(person, position - 1, day(1))).toEqual([false, false]);
    });

    it("keeps it when that kept what it found there", async () => {
      const person = await forgettings("eve");
      const position = await person.forget({ retained: ["profile"] }, day(3));
      expect(await chosen(person, position - 1, day(1), until(day(4)))).toEqual([false, false]);
    });

    it("goes by the first forgetting of the category once it is there, as any value", async () => {
      const { reseal, keep, forget } = await forgettings("eve");
      const kept = await keep("invoices");
      const position = await forget({ retained: ["invoices"], fingerprints: [kept.fingerprint] });
      await forget({ categories: ["invoices"] });
      expect(
        await reseal().event("eve", "invoices", position - 1, undefined, () => "invoices"),
      ).toMatchObject({ discarded: false, key: { fingerprint: kept.fingerprint } });
    });

    describe("while its move waits for the operator", () => {
      const waiting = (clearWas: (asked: string) => readonly string[]) => ({
        from: [],
        acceptedAt: null,
        clearWas,
        waits: (there: string) => there === "profile",
      });

      it("discards a key when an earlier forgetting forgot it in the category it goes to", async () => {
        const { reseal, forget } = await forgettings("eve");
        const position = await forget({ categories: ["invoices"] }, day(2));
        await forget({ retained: ["profile"] }, day(4));
        const before = waiting((asked) => [asked < day(3) ? "invoices" : "profile"]);
        expect(await reseal().event("eve", "invoices", position - 1, before)).toMatchObject({
          discarded: true,
        });
      });

      it("discards a key when the forgetting that kept a part of it forgot another", async () => {
        const { reseal, keep, forget } = await forgettings("eve");
        const kept = await keep("profile");
        const position = await forget(
          { retained: ["profile"], categories: ["invoices"], fingerprints: [kept.fingerprint] },
          day(2),
        );
        const before = waiting(() => ["profile", "invoices"]);
        expect(await reseal().event("eve", "invoices", position - 1, before)).toMatchObject({
          discarded: true,
        });
      });

      it("keeps it there though a later forgetting forgot what the person was given since", async () => {
        const { reseal, keep, forget } = await forgettings("eve");
        const kept = await keep("profile");
        const position = await forget(
          { retained: ["profile"], fingerprints: [kept.fingerprint] },
          day(2),
        );
        await forget({ retained: ["profile"], categories: ["profile"] }, day(3));
        const before = waiting(() => ["profile"]);
        expect(await reseal().event("eve", "invoices", position - 1, before)).toMatchObject({
          discarded: false,
          key: { fingerprint: kept.fingerprint, category: "profile" },
        });
      });

      it("discards a key for what a payload holds of it, whatever tells where it was", async () => {
        const { reseal, keep, forget } = await forgettings("eve");
        const kept = await keep("profile");
        await forget({ retained: ["profile"], fingerprints: [kept.fingerprint] }, day(2));
        const before = waiting(() => ["profile"]);
        const was = (): string => "profile";
        expect(await reseal().payload("eve", "invoices", day(1), before, was)).toMatchObject({
          discarded: true,
        });
      });

      it("keeps it where it was, under the key that kept it there", async () => {
        const { reseal, keep, forget } = await forgettings("eve");
        const kept = await keep("profile");
        const position = await forget(
          { retained: ["profile"], fingerprints: [kept.fingerprint] },
          day(2),
        );
        const before = waiting(() => ["profile"]);
        expect(await reseal().event("eve", "invoices", position - 1, before)).toMatchObject({
          discarded: false,
          key: { fingerprint: kept.fingerprint, category: "profile" },
        });
      });
    });
  });

  it("discards a key for what an event held of a category declared after the person was forgotten as a whole", async () => {
    const { storage } = await setup();
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "ana",
      expectedVersion: 0,
      events: [
        forgotten("ana", 1, { whole: true, categories: ["default"], retained: [], expired: [] }),
      ],
    });
    const keys = createResealKeys({ transaction: storage, keys: keysOver(storage.personalKeys) });
    expect(await keys.event("ana", "default", 3)).toMatchObject({ discarded: true });
    expect(await keys.event("ana", "profile", 3)).toMatchObject({ discarded: true });
    expect(await storage.personalKeys.list("ana")).toEqual([]);
  });

  it("seals a payload under the key the person holds unless forgotten after it was written, or ever when nothing says when, and creates none for a forgotten person", async () => {
    const { storage, keys, back, kept } = await setup();
    expect(await keys.payload("kept", "default", null)).toMatchObject({
      discarded: false,
      key: { fingerprint: kept.fingerprint },
    });
    expect(await keys.payload("back", "default", "2026-01-01T00:00:00.000Z")).toMatchObject({
      discarded: true,
    });
    expect(await keys.payload("back", "default", "2026-01-03T00:00:00.000Z")).toMatchObject({
      discarded: false,
      key: { fingerprint: back.fingerprint },
    });
    expect(await keys.payload("back", "default", "2026-01-02T00:00:00.000Z")).toMatchObject({
      discarded: false,
    });
    // Nothing says when it was written: it is taken as written before the forgetting.
    expect(await keys.payload("back", "default", null)).toMatchObject({ discarded: true });
    expect(await keys.payload("gone", "default", null)).toMatchObject({ discarded: true });
    expect(await storage.personalKeys.list("gone")).toEqual([]);
    expect(await keys.payload("new", "default", null)).toMatchObject({ discarded: false });
    expect(await storage.personalKeys.get("new", "default")).not.toBeNull();
  });

  it("seals the text of an error under every key the person holds, never a new one", async () => {
    const { storage, keys, kept } = await setup();
    expect(await keys.errorText("kept", "2026-01-01T00:00:00.000Z")).toMatchObject({
      discarded: false,
      keys: [{ category: "default", key: { fingerprint: kept.fingerprint } }],
    });
    expect(await keys.errorText("back", "2026-01-01T00:00:00.000Z")).toMatchObject({
      discarded: true,
    });
    expect(await keys.errorText("back", "2026-01-03T00:00:00.000Z")).toMatchObject({
      discarded: false,
    });
    expect(await keys.errorText("back", "2026-01-02T00:00:00.000Z")).toMatchObject({
      discarded: false,
    });
    expect(await keys.errorText("new", "2026-01-01T00:00:00.000Z")).toMatchObject({
      discarded: true,
      keys: [{ category: "default" }],
    });
    expect(await storage.personalKeys.list("new")).toEqual([]);
  });

  it("takes a forgetting recorded with no payload as one of every category", async () => {
    const { storage } = await setup();
    await storage.personalKeys.add("old", "default", await newStoredKey());
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "old",
      expectedVersion: 0,
      events: [{ ...forgotten("old", 1), payload: null }],
    });
    const keys = createResealKeys({ transaction: storage, keys: keysOver(storage.personalKeys) });
    expect(await keys.event("old", "profile", 3)).toMatchObject({ discarded: true });
    expect(await keys.errorText("old", "2026-01-01T00:00:00.000Z")).toMatchObject({
      discarded: true,
    });
  });

  it("seals the text of an error filed before a forgetting that forgot or kept a category under a key nobody keeps", async () => {
    const { storage } = await setup();
    for (const [person, payload] of [
      ["eve", { whole: false, categories: ["profile"], retained: [], expired: [] }],
      ["fay", { whole: false, categories: [], retained: ["invoices"], expired: [] }],
    ] as const) {
      await storage.personalKeys.add(person, "default", await newStoredKey());
      await storage.eventStore.append({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: person,
        expectedVersion: 0,
        events: [forgotten(person, 1, payload)],
      });
    }
    const keys = createResealKeys({ transaction: storage, keys: keysOver(storage.personalKeys) });
    for (const person of ["eve", "fay"]) {
      expect(await keys.errorText(person, "2026-01-01T00:00:00.000Z")).toMatchObject({
        discarded: true,
      });
      expect(await keys.errorText(person, "2026-01-03T00:00:00.000Z")).toMatchObject({
        discarded: false,
      });
    }
  });

  it("seals the text of an error under the keys of every category in order, past a forgetting that only ended a retention", async () => {
    const { storage } = await setup();
    const profile = await storage.personalKeys.add("ana", "profile", await newStoredKey());
    const held = await storage.personalKeys.add("ana", "default", await newStoredKey());
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "ana",
      expectedVersion: 0,
      events: [
        forgotten("ana", 1, { whole: false, categories: [], retained: [], expired: ["invoices"] }),
      ],
    });
    const keys = createResealKeys({ transaction: storage, keys: keysOver(storage.personalKeys) });
    expect(await keys.errorText("ana", "2026-01-01T00:00:00.000Z")).toMatchObject({
      discarded: false,
      keys: [
        { category: "default", key: { fingerprint: held.fingerprint } },
        { category: "profile", key: { fingerprint: profile.fingerprint } },
      ],
    });
  });
});

describe("marksFingerprint of a retired type", () => {
  const marks: PersonalMarks = { person: null, fields: ["email"], categories: {} };
  const retiredWith = (sets: readonly (PersonalMarks | null)[]) => {
    const { aggregates, processes } = runtimes({});
    const customer = aggregates.byName.customer as unknown as { retired: Set<string> };
    customer.retired = new Set(["CustomerRegistered"]);
    return {
      aggregates: {
        ...aggregates,
        storedMarks: storedMarksOf(
          sets.map((set) => ({
            aggregateType: "customer",
            type: "CustomerRegistered",
            fingerprint: marksSetFingerprint(set),
            marks: set,
            firstSeenAt: "2026-01-01T00:00:00.000Z",
            sealedThrough: null,
            begins: false,
          })),
          aggregates,
        ),
      },
      processes,
    };
  };

  it("names it by the one set recorded for it as it was named while current, so retiring it walks nothing again", () => {
    const current = runtimes({ events: { CustomerRegistered: marks } });
    expect(marksFingerprint(retiredWith([marks]))).toEqual(marksFingerprint(current));
    expect(marksFingerprint(retiredWith([null, marks]))).toEqual(marksFingerprint(current));
    expect(walkFingerprint(retiredWith([marks]))).toEqual(walkFingerprint(current));
  });

  it("names one that was renamed by the first name it had, and by the sets recorded under any of its names", () => {
    const current = runtimes({ events: { CustomerSignedUp: marks } });
    const recorded = retiredRenamed([{ type: "CustomerSignedUp", marks }]);
    expect(marksFingerprint(recorded)).toEqual(marksFingerprint(current));
    expect(walkFingerprint(recorded)).toEqual(walkFingerprint(current));
    expect(
      marksFingerprint(
        retiredRenamed([
          { type: "CustomerSignedUp", marks },
          { type: "CustomerRegistered", marks },
        ]),
      ),
    ).toEqual(marksFingerprint(current));
  });

  it("names it by every set recorded for it, so a set it did not have while current walks again", () => {
    const current = runtimes({ events: { CustomerRegistered: marks } });
    const other: PersonalMarks = {
      person: null,
      fields: ["email"],
      categories: { email: "profile" },
    };
    expect(marksFingerprint(retiredWith([other, marks]))).not.toEqual(marksFingerprint(current));
    expect(marksFingerprint(retiredWith([other, marks]))).toEqual(
      marksFingerprint(retiredWith([marks, other])),
    );
    expect(marksFingerprint(retiredWith([null]))).toBeNull();
    expect(marksFingerprint(retiredWith([]))).toBeNull();
  });
});

describe("planEventReseal of a retired type", () => {
  // `sealedLast`: the index of the set a walk last sealed every value under.
  const retiredWith = (sets: readonly (PersonalMarks | null)[], sealedLast?: number) => {
    const { aggregates, processes } = runtimes({});
    const customer = aggregates.byName.customer as unknown as { retired: Set<string> };
    customer.retired = new Set(["CustomerRegistered"]);
    return {
      aggregates: {
        ...aggregates,
        storedMarks: storedMarksOf(
          sets.map((set, index) => ({
            aggregateType: "customer",
            type: "CustomerRegistered",
            fingerprint: marksSetFingerprint(set),
            marks: set,
            firstSeenAt: "2026-01-01T00:00:00.000Z",
            sealedThrough: index === sealedLast ? 1 : null,
            begins: false,
          })),
          aggregates,
        ),
      },
      processes,
    };
  };

  it("leaves what it holds sealed as it is, in another category than the set recorded for it", async () => {
    const at = inEvent("email");
    const email = await seal({
      place: at.place,
      key: await openedKey(await newStoredKey()),
      person: "c-1",
      category: "default",
      value: "a@b.c",
    });
    expect(
      planEventReseal({
        event: event({ payload: { customerId: "c-1", email }, person: "c-1" }),
        ...retiredWith([
          { person: "customerId", fields: ["email"], categories: { email: "profile" } },
        ]),
      }),
    ).toBeNull();
  });

  it("seals what it holds in the clear under every set recorded for it, each field in the category of the set a walk last sealed under", async () => {
    const { aggregates, processes } = retiredWith(
      [
        { person: null, fields: ["email", "phone"], categories: { email: "profile" } },
        null,
        { person: null, fields: ["email"], categories: {} },
      ],
      0,
    );
    const sealed = await sealedWith(
      planEventReseal({
        event: event({ payload: { email: "ana@example.com", phone: "600", name: "Ana" } }),
        aggregates,
        processes,
      }),
    );
    expect(sealed.person).toBe("c-1");
    expect([...sealed.categories].sort()).toEqual(["default", "profile"]);
    const value = sealed.value as Record<string, unknown>;
    expect(value.name).toBe("Ana");
    expect(value.email).toMatchObject({ $personal: { person: "c-1", category: "profile" } });
    expect(value.phone).toMatchObject({ $personal: { person: "c-1" } });
    expect(categoryOf(value.phone as never)).toBe("default");
  });

  it("seals by the sets recorded under a former name an event stored under it, read under the name it was retired as", async () => {
    const { aggregates, processes } = retiredRenamed([
      { type: "CustomerSignedUp", marks: { person: null, fields: ["email"], categories: {} } },
    ]);
    const sealed = await sealedWith(
      planEventReseal({
        event: event({ payload: { email: "ana@example.com", name: "Ana" } }),
        aggregates,
        processes,
      }),
    );
    const value = sealed.value as Record<string, unknown>;
    expect(value.email).toMatchObject({ $personal: { person: "c-1" } });
    expect(value.name).toBe("Ana");
  });

  it("leaves in the clear, unsealable, a field its sets give different categories with no walk sealed under one of them last, and the whole event when it names nobody", async () => {
    const { aggregates, processes } = retiredWith([
      { person: null, fields: ["email", "phone"], categories: { email: "profile" } },
      { person: null, fields: ["email"], categories: {} },
    ]);
    const payload = { email: "ana@example.com", phone: "600" };
    const plan = planEventReseal({ event: event({ payload }), aggregates, processes });
    expect(plan).toMatchObject({ unsealable: true });
    const sealed = await sealedWith(plan);
    const value = sealed.value as Record<string, unknown>;
    expect(value.email).toBe("ana@example.com");
    expect(value.phone).toMatchObject({ $personal: { person: "c-1" } });

    const byField = retiredWith([
      { person: "customerId", fields: ["email", "phone"], categories: { email: "profile" } },
      { person: "customerId", fields: ["email"], categories: {} },
    ]);
    expect(planEventReseal({ event: event({ payload }), ...byField })).toBe("unsealable");
  });

  it("leaves what it holds sealed as it is, under whatever category, since no schema says which is its own", async () => {
    const key = await openedKey(await newStoredKey());
    const email = await seal({
      place: inEvent("email").place,
      key,
      person: "c-1",
      category: "default",
      value: "ana@example.com",
    });
    const { aggregates, processes } = retiredWith([
      { person: null, fields: ["email"], categories: { email: "profile" } },
    ]);
    expect(
      planEventReseal({
        event: event({ person: "c-1", payload: { email } }),
        aggregates,
        processes,
      }),
    ).toBeNull();
  });

  it("marks unsealable, after sealing what it can, a value in the clear a set marks for somebody the event does not name", async () => {
    const { aggregates, processes } = retiredWith([
      { person: "customerId", fields: ["address"], categories: {} },
      { person: null, fields: ["email"], categories: {} },
    ]);
    const plan = planEventReseal({
      event: event({
        person: "c-1",
        payload: { customerId: "c-2", address: "Bilbao", email: "a@b.c" },
      }),
      aggregates,
      processes,
    });
    expect(plan).toMatchObject({ person: "c-1", unsealable: true });
    const value = (await sealedWith(plan)).value as Record<string, unknown>;
    expect(value.address).toBe("Bilbao");
    expect(isSealed(value.email)).toBe(true);
    expect(
      planEventReseal({
        event: event({ person: "c-1", payload: { customerId: "c-2", address: "Bilbao" } }),
        aggregates,
        processes,
      }),
    ).toBe("unsealable");
    expect(
      planEventReseal({
        event: event({ person: "c-1", payload: { customerId: "c-2", address: "Bilbao" } }),
        ...retiredWith([{ person: "customerId", fields: ["address"], categories: {} }]),
      }),
    ).toBe("unsealable");
  });

  it("leaves unsealable the state of a retired process whose sets mark it only for somebody the event does not name", () => {
    const { aggregates, processes } = runtimes({});
    const customer = aggregates.byName.customer as unknown as { retiredProcesses: Set<string> };
    customer.retiredProcesses = new Set(["onboarding"]);
    const retiring = {
      ...aggregates,
      storedMarks: storedMarksOf(
        [
          {
            aggregateType: "process:customer.onboarding",
            type: "ProcessHandled",
            fingerprint: marksSetFingerprint(byField),
            marks: byField,
            firstSeenAt: "2026-01-01T00:00:00.000Z",
            sealedThrough: null,
            begins: false,
          },
        ],
        aggregates,
      ),
    };
    const lifecycle = (state: object) =>
      planEventReseal({
        event: event({
          aggregateType: "process:customer.onboarding",
          type: "ProcessHandled",
          person: "c-1",
          payload: { step: "x", state },
        }),
        aggregates: retiring,
        processes,
      });
    expect(lifecycle({ customerId: "c-2", address: "Bilbao" })).toBe("unsealable");
    expect(lifecycle({ customerId: "c-2" })).toBeNull();
  });
});

describe("planUpcastReseal", () => {
  type Upcast = (payload: { customerId?: string; mail?: string | null; note?: string }) => unknown;
  const upcasting = (
    marks: PersonalMarks | null,
    upcast: Upcast = (payload) => ({ customerId: payload.customerId, email: payload.mail }),
  ) =>
    ({
      byName: {
        customer: {
          name: "customer",
          eventsByType: {
            CustomerRegistered: {
              type: "CustomerRegistered",
              personal: marks,
              schemaVersion: 2,
              upcasts: [upcast],
            },
          },
          retired: new Set(),
          retiredProcesses: new Set(),
          commands: {},
        },
      },
      storedStream: (type: string) => type,
      commandsByType: {},
      storedMarks: NO_STORED_MARKS,
      categories: new Set(["default"]),
    }) as unknown as AggregatesRuntime;
  const marked: PersonalMarks = { person: "customerId", fields: ["email"], categories: {} };
  const older = (overrides: Partial<StoredEvent>) =>
    event({ type: "CustomerRegistered", ...overrides });
  const plan = (aggregates: AggregatesRuntime, overrides: Partial<StoredEvent>) =>
    planUpcastReseal({ event: older(overrides), aggregates });

  it("plans nothing for an event in its current shape, a system event, or one of a type that marks nothing", () => {
    const current = { metadata: { ...older({}).metadata, schemaVersion: 2 } };
    const system = { metadata: { ...older({}).metadata, system: true } };
    for (const [aggregates, overrides] of [
      [upcasting(marked), current],
      [upcasting(marked), system],
      [upcasting(null), {}],
      [upcasting(marked), { type: "CustomerGone" }],
    ] as const) {
      expect(plan(aggregates, overrides)).toBeNull();
      expect(needsUpcastRewrite({ event: older(overrides), aggregates })).toBe(false);
    }
    expect(needsUpcastRewrite({ event: older({}), aggregates: upcasting(marked) })).toBe(true);
  });

  it("rewrites as it is an event that names nobody and holds no marked value, and leaves one that holds one", () => {
    expect(plan(upcasting(marked), { payload: { note: "x" } })).toEqual({
      bare: { customerId: undefined, email: undefined },
      schemaVersion: 2,
    });
    expect(plan(upcasting(marked), { payload: { mail: "ana@example.com" } })).toBe("unsealable");
    // One the upcasts make no object of names nobody, and holds nothing marked.
    expect(
      plan(
        upcasting(marked, () => null),
        { payload: { mail: "ana@example.com" } },
      ),
    ).toEqual({
      bare: null,
      schemaVersion: 2,
    });
  });

  it("hands the upcasts the type, aggregate id, timestamp and version of the event, and nothing else", () => {
    const contexts: unknown[] = [];
    const aggregates = {
      byName: {
        customer: {
          name: "customer",
          eventsByType: {
            CustomerRegistered: {
              type: "CustomerRegistered",
              personal: marked,
              schemaVersion: 2,
              upcasts: [
                (payload: object, given: unknown) => {
                  contexts.push(given);
                  return payload;
                },
              ],
            },
          },
          commands: {},
        },
      },
      storedStream: (type: string) => type,
      commandsByType: {},
    } as unknown as AggregatesRuntime;
    const held = older({ aggregateId: "c-7", version: 5, payload: { note: "x" } });
    planUpcastReseal({ event: held, aggregates });
    expect(contexts[0]).toStrictEqual({
      type: "CustomerRegistered",
      aggregateId: "c-7",
      timestamp: held.timestamp,
      version: 5,
    });
  });

  it("opens what it holds sealed, null where no key opens it, upcasts it and seals the current fields", async () => {
    const key = await openedKey(await newStoredKey());
    const sealed = await seal({
      place: inEvent("mail").place,
      key,
      person: "c-1",
      category: "default",
      value: "ana@example.com",
    });
    for (const [opens, expected] of [
      [true, "ana@example.com"],
      [false, null],
    ] as const) {
      const planned = plan(upcasting(marked), {
        person: "c-1",
        payload: { customerId: "c-1", mail: sealed },
      });
      if (planned === null || planned === "unsealable" || "bare" in planned) {
        throw new Error("no plan");
      }
      expect(planned).toMatchObject({ person: "c-1", schemaVersion: 2 });
      const opened = await planned.opened(async (value, at) =>
        opens ? { value: await unseal({ key, sealed: value, ...at }), key } : null,
      );
      expect(opened?.sealing).toEqual([
        {
          field: "email",
          category: "default",
          from: opens ? [key.fingerprint] : [],
          sealedIn: opens ? ["default"] : [],
          heldAs: opens ? ["mail"] : [],
          ...(opens ? {} : { namedAs: expect.any(Function), leftInClear: expect.any(Function) }),
        },
      ]);
      const rewritten = (await opened?.seal(() => key)) as Record<string, unknown>;
      expect(rewritten.customerId).toBe("c-1");
      expect(rewritten).not.toHaveProperty("mail");
      expect(await unseal({ key, sealed: rewritten.email as never, ...inEvent("email") })).toBe(
        expected,
      );
    }
  });

  it.each([
    ["goes", (mail: unknown) => mail, ["mail"], []],
    [
      "stays, as its upcast throws on a null",
      (mail: unknown) => String(mail ?? raise()),
      [],
      ["mail"],
    ],
  ])(
    "tells whether one held in the clear %s where it is stored",
    async (_, email, giving, left) => {
      const planned = plan(
        upcasting(marked, ({ mail, ...rest }) => ({ ...rest, email: email(mail) })),
        { person: "c-1", payload: { customerId: "c-1", mail: "ana@example.com" } },
      );
      if (planned === null || planned === "unsealable" || "bare" in planned) {
        throw new Error("no plan");
      }
      const opened = await planned.opened(async () => null);
      const clear = opened.inPlace?.();
      expect([...(clear?.giving.keys() ?? [])]).toEqual(giving);
      expect([...(clear?.left.keys() ?? [])]).toEqual(left);
      expect(opened.sealing.map(({ leftInClear }) => leftInClear?.())).toEqual([left.length > 0]);
    },
  );

  it("has nothing to seal of a payload that is no object", async () => {
    const planned = plan(
      upcasting(marked, (payload) => payload),
      { person: "c-1", payload: "as it was" as never },
    );
    if (planned === null || planned === "unsealable" || "bare" in planned) {
      throw new Error("no plan");
    }
    const opened = await planned.opened(async () => null);
    expect(opened?.sealing).toEqual([]);
    expect(await opened?.seal(() => newStoredKey() as never)).toBe("as it was");
  });

  it("follows the value a field copies, not the one that only decides whether it is there", async () => {
    const mailed = await openedKey(await newStoredKey());
    const noted = await openedKey(await newStoredKey());
    const keys = [mailed, noted];
    const of = { person: "c-1", category: "default" };
    const mail = await seal({
      ...of,
      place: inEvent("mail").place,
      key: mailed,
      value: "ana@example.com",
    });
    const note = await seal({
      ...of,
      place: inEvent("note").place,
      key: noted,
      value: "subscribed",
    });
    const followed = async (email: Upcast) => {
      const planned = plan(upcasting(marked, email), {
        person: "c-1",
        payload: { customerId: "c-1", mail, note },
      });
      if (planned === null || planned === "unsealable" || "bare" in planned) {
        throw new Error("no plan");
      }
      const opened = await planned.opened(async (value) => ({
        value: value === mail ? "ana@example.com" : "subscribed",
        key: value === mail ? mailed : noted,
      }));
      return opened?.sealing[0]?.from.map((of) => keys.findIndex((key) => key.fingerprint === of));
    };
    expect(await followed(({ mail, note }) => ({ email: note === null ? null : mail }))).toEqual([
      0,
    ]);
    expect(await followed(({ mail, note }) => ({ email: `${mail} ${note}` }))).toEqual([0, 1]);
  });

  it("names the person the current shape names, or the aggregate when the marks name no field", async () => {
    const byField = plan(upcasting(marked), { payload: { customerId: "c-2", mail: "a@b.c" } });
    expect(byField).toMatchObject({ person: "c-2" });
    expect(
      plan(upcasting(marked), { person: "c-1", payload: { customerId: "c-2", mail: "a@b.c" } }),
    ).toMatchObject({ person: "c-1" });
    const byAggregate = plan(upcasting({ person: null, fields: ["email"], categories: {} }), {
      aggregateId: "c-3",
      payload: { mail: "a@b.c" },
    });
    expect(byAggregate).toMatchObject({ person: "c-3" });
    // Whether or not it holds a value there yet, as the store names it as it appends.
    expect(
      plan(upcasting({ person: null, fields: ["email"], categories: {} }), {
        aggregateId: "c-4",
        payload: {},
      }),
    ).toMatchObject({ person: "c-4" });
    if (byAggregate === null || byAggregate === "unsealable" || "bare" in byAggregate) {
      throw new Error("no plan");
    }
    const key = await openedKey(await newStoredKey());
    const opened = await byAggregate.opened(async () => null);
    const rewritten = (await opened?.seal(() => key)) as Record<string, unknown> | undefined;
    expect(isSealed(rewritten?.email)).toBe(true);
  });

  const reshaping = (upcast: (payload: Record<string, unknown>) => unknown, marks: PersonalMarks) =>
    ({
      byName: {
        customer: {
          name: "customer",
          eventsByType: {
            CustomerRegistered: {
              type: "CustomerRegistered",
              personal: marks,
              schema: z.object({ customerId: z.string(), email: z.string().nullable() }),
              schemaVersion: 2,
              upcasts: [upcast],
            },
          },
          retired: new Set(),
          retiredProcesses: new Set(),
          commands: {},
        },
      },
      storedStream: (type: string) => type,
      commandsByType: {},
      storedMarks: NO_STORED_MARKS,
      categories: new Set(["default"]),
    }) as unknown as AggregatesRuntime;

  const rewrittenBy = async (
    upcast: (payload: Record<string, unknown>) => unknown,
    payload: (sealed: (value: string) => Promise<unknown>) => Promise<object>,
    marks: PersonalMarks = marked,
  ) => {
    const key = await openedKey(await newStoredKey());
    const sealer = createTestSealer();
    const stored = await sealer.keptIn(
      await payload((value) => sealer.seal({ key, person: "c-1", category: "default", value })),
      (field) => inEvent(field),
    );
    const planned = plan(reshaping(upcast, marks), { person: "c-1", payload: stored });
    if (planned === null || planned === "unsealable" || "bare" in planned) {
      throw new Error("no plan");
    }
    const opened = await planned.opened(async (value, at) => ({
      value: await unseal({ key, sealed: value, ...at }),
      key,
    }));
    if (opened === null) throw new Error("nothing to seal");
    const rewritten = (await opened.seal(() => key)) as Record<string, unknown>;
    return { key, stored: stored as Record<string, unknown>, opened, rewritten };
  };

  // What a redaction sealed for good, as it leaves it, under a key no store keeps.
  const redactedValue = async (value: string) =>
    seal({
      place: inEvent("mail").place,
      key: await openedKey(await newStoredKey()),
      person: "c-1",
      category: "default",
      value,
      redacted: true,
    });

  const redactedBy = async (
    upcast: (payload: Record<string, unknown>) => unknown,
    marks: PersonalMarks,
    held: Readonly<Record<string, unknown>>,
  ) => {
    const key = await openedKey(await newStoredKey());
    const planned = plan(reshaping(upcast, marks), { person: "c-1", payload: held });
    if (planned === null || planned === "unsealable" || "bare" in planned) {
      throw new Error("no plan");
    }
    // A key that sealed a value for good is in no store: nothing opens it.
    const opened = await planned.opened(async (value, at) =>
      value.$personal.redacted === true
        ? null
        : { value: await unseal({ key, sealed: value, ...at }), key },
    );
    const rewritten = (await opened.seal(() => key)) as Record<string, unknown>;
    return { key, opened, rewritten };
  };

  const redactedAgain = (value: unknown, category = "default") =>
    isSealed(value) &&
    value.$personal.redacted === true &&
    value.$personal.person === "c-1" &&
    categoryOf(value) === category;

  it("seals for good again, in the current shape, what a redaction sealed for good gives, never for the person", async () => {
    const key = await openedKey(await newStoredKey());
    const name = await seal({
      place: inEvent("name").place,
      key,
      person: "c-1",
      category: "default",
      value: "Ana",
    });
    const { opened, rewritten } = await redactedBy(
      (payload) => ({ customerId: payload.customerId, email: payload.mail, name: payload.name }),
      { person: "customerId", fields: ["email", "name"], categories: { email: "contact" } },
      { customerId: "c-1", mail: await redactedValue("ana@example.com"), name },
    );
    expect(categoriesIn(opened)).toEqual([]);
    expect(opened.guessed).toBeUndefined();
    expect(redactedAgain(rewritten.email, "contact")).toBe(true);
    await expect(
      unseal({ key, sealed: rewritten.email as never, ...inEvent("email") }),
    ).resolves.toBeNull();
    // Passed along to a key the schema does not declare, it keeps its envelope.
    expect(rewritten.name).toEqual(name);
  });

  it("seals for good no field the current shape leaves out, and guesses none where every marked field holds a value", async () => {
    const left = await redactedBy(
      (payload) =>
        payload.mail === null
          ? { customerId: payload.customerId }
          : { customerId: payload.customerId, email: payload.mail },
      { person: "customerId", fields: ["email"], categories: {} },
      { customerId: "c-1", mail: await redactedValue("ana@example.com") },
    );
    expect(left.rewritten).toEqual({ customerId: "c-1" });
    const unread = await redactedBy(
      (payload) => ({ customerId: payload.customerId, email: "unknown", name: "Ana" }),
      { person: "customerId", fields: ["email", "name"], categories: {} },
      { customerId: "c-1", mail: await redactedValue("ana@example.com") },
    );
    expect(unread.opened.guessed).toBeUndefined();
  });

  it("seals for good every marked field left null where its upcasts do not tell which one it gives, and says which", async () => {
    const { opened, rewritten } = await redactedBy(
      (payload) => ({
        customerId: payload.customerId,
        email: typeof payload.mail === "object" && payload.mail !== null ? "kept" : null,
        name: "Ana",
      }),
      { person: "customerId", fields: ["email", "name"], categories: {} },
      { customerId: "c-1", mail: await redactedValue("ana@example.com") },
    );
    expect(opened.guessed).toEqual(["email"]);
    expect(categoriesIn(opened)).toEqual(["default"]);
    expect(redactedAgain(rewritten.email)).toBe(true);
    expect(redactedAgain(rewritten.name)).toBe(false);
    expect(isSealed(rewritten.name)).toBe(true);
  });

  it("keeps an envelope the upcasts carry to a key the current schema does not declare, as it is under its own name, and sealed under the same key there under another", async () => {
    const { key, stored, rewritten } = await rewrittenBy(
      (payload) => ({ ...payload, email: payload.mail, legacy: payload.note }),
      async (sealed) => ({
        customerId: "c-1",
        mail: await sealed("ana@example.com"),
        note: await sealed("call after 5"),
        source: "web",
      }),
    );
    expect(rewritten.mail).toEqual(stored.mail);
    expect(rewritten.note).toEqual(stored.note);
    const legacy = rewritten.legacy as SealedValue;
    expect(legacy.$personal.key).toBe(key.fingerprint);
    expect(await unseal({ key, sealed: legacy, ...inEvent("legacy") })).toBe("call after 5");
    expect(rewritten.source).toBe("web");
    expect(rewritten.email).not.toEqual(stored.mail);
    expect(await unseal({ key, sealed: rewritten.email as never, ...inEvent("email") })).toBe(
      "ana@example.com",
    );
    expect(JSON.stringify(rewritten)).not.toContain("call after 5");
  });

  it("keeps under the key and category it has an envelope the upcasts carry to a key the marks name and the current schema does not declare", async () => {
    const { key, opened, rewritten } = await rewrittenBy(
      (payload) => ({ customerId: payload.customerId, email: payload.mail, legacy: payload.note }),
      async (sealed) => ({
        customerId: "c-1",
        mail: await sealed("ana@example.com"),
        note: await sealed("call after 5"),
      }),
      { ...marked, fields: ["email", "legacy"], categories: { legacy: "profile" } },
    );
    const legacy = rewritten.legacy as SealedValue;
    expect(categoryOf(legacy)).toBe("default");
    expect(await unseal({ key, sealed: legacy, ...inEvent("legacy") })).toBe("call after 5");
    expect(categoriesIn(opened)).toEqual(["default"]);
  });

  it("seals in the default category what the upcasts make, under a key the current schema does not declare, of a value they opened, and each marked field in its own", async () => {
    const { key, opened, rewritten } = await rewrittenBy(
      (payload) => ({
        customerId: payload.customerId,
        email: payload.mail,
        domain: String(payload.mail).split("@")[1],
        source: "web",
      }),
      async (sealed) => ({ customerId: "c-1", mail: await sealed("ana@example.com") }),
      { ...marked, categories: { email: "profile" } },
    );
    expect(categoriesIn(opened)).toEqual(["profile", "default"]);
    expect(rewritten.email).toMatchObject({
      $personal: { category: "profile", before: ["default"] },
    });
    expect(rewritten.domain).toMatchObject({ $personal: { person: "c-1" } });
    expect(categoryOf(rewritten.domain as never)).toBe("default");
    expect(await unseal({ key, sealed: rewritten.domain as never, ...inEvent("domain") })).toBe(
      "example.com",
    );
    expect(rewritten.source).toBe("web");
    expect(JSON.stringify(rewritten)).not.toContain("example.com");
  });

  it("seals every value under a key the current schema does not declare that the stored payload did not hold as it is, when the upcasts cannot read an envelope", async () => {
    const { key, rewritten } = await rewrittenBy(
      (payload) => ({
        customerId: payload.customerId,
        email: payload.mail,
        domain: (payload.mail as string).split("@")[1],
        source: "web",
        kept: payload.kept,
      }),
      async (sealed) => ({ customerId: "c-1", mail: await sealed("ana@example.com"), kept: 7 }),
    );
    expect(await unseal({ key, sealed: rewritten.domain as never, ...inEvent("domain") })).toBe(
      "example.com",
    );
    expect(await unseal({ key, sealed: rewritten.source as never, ...inEvent("source") })).toBe(
      "web",
    );
    expect(rewritten.kept).toBe(7);
    expect(JSON.stringify(rewritten)).not.toContain("example.com");
  });

  it("seals no marked field the current shape leaves out, and writes a shape the upcasts make no object of as they make it", async () => {
    const left = await rewrittenBy(
      (payload) => ({ customerId: payload.customerId }),
      async () => ({ customerId: "c-1" }),
    );
    expect(categoriesIn(left.opened)).toEqual([]);
    expect(left.rewritten).toEqual({ customerId: "c-1" });
    const unshaped = await rewrittenBy(
      () => null,
      async (sealed) => ({ customerId: "c-1", mail: await sealed("ana@example.com") }),
    );
    expect(categoriesIn(unshaped.opened)).toEqual([]);
    expect(unshaped.rewritten).toBeNull();
    expect(
      plan(
        reshaping(() => null, marked),
        { payload: { mail: "ana@example.com" } },
      ),
    ).toEqual({
      bare: null,
      schemaVersion: 2,
    });
  });

  it("goes by the stored payload when the upcasts make no object of an envelope where they expected a value", async () => {
    const { key, stored, rewritten } = await rewrittenBy(
      (payload) =>
        isSealed(payload.mail)
          ? null
          : { customerId: payload.customerId, email: payload.mail, note: payload.note, hint: 7 },
      async (sealed) => ({
        customerId: "c-1",
        mail: await sealed("ana@example.com"),
        note: await sealed("call after 5"),
      }),
    );
    expect(rewritten.note).toEqual(stored.note);
    expect(await unseal({ key, sealed: rewritten.hint as never, ...inEvent("hint") })).toBe(7);
    expect(await unseal({ key, sealed: rewritten.email as never, ...inEvent("email") })).toBe(
      "ana@example.com",
    );
  });
});

describe("planUpcastReseal of a process's lifecycle event", () => {
  interface Before {
    readonly email?: string | null;
    readonly buyerId?: string | null;
    readonly note?: unknown;
  }
  // `email` became `contact`, and `buyerId` the customer the state names; `note` is no longer
  // declared, though the upcast carries it along.
  const renaming = ({ email, buyerId, ...rest }: Before) => ({
    ...rest,
    contact: email ?? null,
    customerId: buyerId ?? null,
  });
  const contactMarks: PersonalMarks = {
    person: "customerId",
    fields: ["contact"],
    categories: {},
  };
  const withState = (personal: PersonalMarks | null) =>
    ({
      byName: {
        signup: {
          name: "signup",
          eventsByType: {},
          retired: new Set(),
          commands: {},
          processStates: {
            onboarding: {
              upcasts: [renaming],
              schemaVersion: 2,
              schema: z.object({
                contact: z.string().nullable(),
                customerId: z.string().nullable(),
              }),
              personal,
            },
          },
        },
      },
      storedStream: (type: string) => type,
      commandsByType: {},
      storedMarks: NO_STORED_MARKS,
      categories: new Set(["default"]),
    }) as unknown as AggregatesRuntime;
  const lifecycle = (state: Before, overrides: Partial<StoredEvent> = {}) =>
    event({
      aggregateType: "process:signup.onboarding",
      aggregateId: "o-1",
      type: "ProcessHandled",
      payload: { state, eventId: "e-9", eventType: "SignupStarted" },
      metadata: { ...event({}).metadata, system: true },
      ...overrides,
    });
  const inState = (field: string): SealedAt => inEvent(field, lifecycle({}, { person: "c-1" }));
  const sealedState = (plan: ReturnType<typeof planUpcastReseal>) => {
    if (plan !== null && plan !== "unsealable" && "bare" in plan) throw new Error("planned bare");
    return sealedWith(plan);
  };

  it("plans nothing for one written in the state's version, one that carries no state, of a process the registry lacks, or whose state marks nothing", () => {
    const current = lifecycle({}, { metadata: { ...lifecycle({}).metadata, schemaVersion: 2 } });
    for (const [aggregates, held] of [
      [withState(contactMarks), current],
      [withState(contactMarks), lifecycle({}, { type: "ProcessCompleted", payload: {} })],
      [withState(contactMarks), lifecycle({}, { aggregateType: "process:signup.gone" })],
      [withState(null), lifecycle({ email: "ana@example.com" })],
    ] as const) {
      expect(planUpcastReseal({ event: held, aggregates })).toBeNull();
      expect(needsUpcastRewrite({ event: held, aggregates })).toBe(false);
    }
    expect(needsUpcastRewrite({ event: lifecycle({}), aggregates: withState(contactMarks) })).toBe(
      true,
    );
  });

  it("rewrites as it is, beside what else the event carries, a state that holds nothing of anyone, and leaves one that holds a personal value of nobody named", () => {
    const aggregates = withState(contactMarks);
    expect(planUpcastReseal({ event: lifecycle({ email: null }), aggregates })).toEqual({
      bare: {
        state: { contact: null, customerId: null },
        eventId: "e-9",
        eventType: "SignupStarted",
      },
      schemaVersion: 2,
    });
    expect(planUpcastReseal({ event: lifecycle({ email: "ana@example.com" }), aggregates })).toBe(
      "unsealable",
    );
  });

  it("names the instance only while the state holds a personal value, when its marks name no person field", () => {
    const aggregates = withState({ person: null, fields: ["contact"], categories: {} });
    expect(planUpcastReseal({ event: lifecycle({ email: null }), aggregates })).toEqual({
      bare: {
        state: { contact: null, customerId: null },
        eventId: "e-9",
        eventType: "SignupStarted",
      },
      schemaVersion: 2,
    });
    expect(
      planUpcastReseal({ event: lifecycle({ email: "ana@example.com" }), aggregates }),
    ).toMatchObject({ person: "o-1", schemaVersion: 2 });
  });

  it("seals the field its upcasts rename under the person the current state names, keeping unopened an envelope they carry to a key the schema no longer declares", async () => {
    const key = await openedKey(await newStoredKey());
    const note = await seal({
      place: inState("note").place,
      key,
      person: "c-1",
      category: "default",
      value: "ring twice",
    });
    const sealed = await sealedState(
      planUpcastReseal({
        event: lifecycle({ email: "ana@example.com", buyerId: "c-1", note }),
        aggregates: withState(contactMarks),
      }),
    );

    expect(sealed.person).toBe("c-1");
    const payload = sealed.value as { readonly state: Readonly<Record<string, unknown>> };
    expect(payload).toMatchObject({ eventId: "e-9", eventType: "SignupStarted" });
    expect(Object.keys(payload.state).sort()).toEqual(["contact", "customerId", "note"]);
    expect(payload.state.note).toEqual(note);
    expect(payload.state.customerId).toBe("c-1");
    expect(isSealed(payload.state.contact)).toBe(true);
    expect(
      await unseal({
        key: sealed.key,
        sealed: payload.state.contact as SealedValue,
        ...inState("contact"),
      }),
    ).toBe("ana@example.com");
  });

  it("keeps a personal field that holds null so, as the store writes a state", async () => {
    const sealed = await sealedState(
      planUpcastReseal({
        event: lifecycle({ email: null }, { person: "c-1" }),
        aggregates: withState({ person: null, fields: ["contact"], categories: {} }),
      }),
    );

    expect(sealed.categories).toEqual([]);
    expect((sealed.value as { readonly state: object }).state).toEqual({
      contact: null,
      customerId: null,
    });
  });
});

describe("walkFingerprint of a process's state", () => {
  it("names the schema version of a marked state with upcasts, which the marks alone do not", () => {
    const marks: PersonalMarks = { person: null, fields: ["email"], categories: {} };
    const versioned = (stateVersion: number) => {
      const { aggregates } = runtimes({});
      const onboarding = {
        name: "signup.onboarding",
        identity: "signup.onboarding",
        personal: marks,
        stateVersion,
      };
      return {
        aggregates,
        processes: { all: [onboarding], retired: [] } as unknown as Pick<
          ProcessesRuntime,
          "all" | "retired"
        >,
      };
    };

    expect(walkFingerprint(versioned(1))).toEqual(marksFingerprint(versioned(1)));
    expect(walkFingerprint(versioned(2))).not.toEqual(walkFingerprint(versioned(1)));
    expect(marksFingerprint(versioned(2))).toEqual(marksFingerprint(versioned(1)));
  });
});

describe("createResealKeys of a value moved past its days", () => {
  const DAY = 86_400_000;
  const ruled = { survivesRequest: false, survivesObjection: false, survivesTenant: false };
  const at = (days: number): string =>
    new Date(Date.parse("2026-01-01") + days * DAY).toISOString();
  const offersRule: AcceptedCategory = {
    ...ruled,
    retention: { months: 0, ms: 7 * DAY },
    acceptedAt: at(0),
  };
  const rules: ReadonlyMap<string, AcceptedCategory> = new Map([
    ["offers", offersRule],
    ["contact", { ...ruled, retention: { months: 0, ms: 30 * DAY }, acceptedAt: at(0) }],
    ["census", { ...ruled, retention: { months: 72, ms: 0 }, acceptedAt: at(0) }],
    ["default", { ...ruled, retention: { months: 0, ms: 7 * DAY }, acceptedAt: at(0) }],
  ]);

  // Ana's keys in `offers` and `contact`, last active on day 0, and what the retention answers.
  const setup = async ({ answer = true, due = true, requested = false } = {}) => {
    const storage = await memory().createStorage();
    const offers = await storage.personalKeys.add("ana", "offers", await newStoredKey());
    const contact = await storage.personalKeys.add("ana", "contact", await newStoredKey());
    const own = await storage.personalKeys.add("ana", "default", await newStoredKey());
    await storage.personalKeys.touch("ana", at(0));
    const asked: { readonly now: string; readonly keys: readonly string[] | null }[] = [];
    const keys = createResealKeys({
      transaction: storage,
      keys: keysOver(storage.personalKeys),
      requested,
      ...(due
        ? {
            due: async (_stores, _person, now, held) => {
              asked.push({
                now: now.toISOString(),
                keys: held === null ? null : held.map(({ category }) => category),
              });
              return answer;
            },
          }
        : {}),
    });
    // A value of those keys moved to `census` by a move accepted on day `accepted`.
    const moved = (
      from: readonly StoredPersonalKey[],
      accepted: number,
      ruleOf: (category: string) => AcceptedCategory | undefined = (name) => rules.get(name),
      record = "e-1",
      told: Pick<SealedBefore, "fromLedger" | "field" | "made"> = {},
    ) =>
      keys.event("ana", "census", 1, {
        ...told,
        record,
        from: from.map(({ fingerprint }) => fingerprint),
        acceptedAt: at(accepted),
        ruleOf,
      });
    const noted = async () =>
      Object.fromEntries(
        (await storage.personalKeys.list("ana")).flatMap(({ category, endedMoves }) =>
          endedMoves === undefined ? [] : [[category, endedMoves]],
        ),
      );
    return { offers, contact, own, asked, keys, moved, noted, storage };
  };

  it("discards it when the retention ends every key it opened under, as of the move", async () => {
    const { offers, contact, asked, moved } = await setup();
    expect(await moved([offers, contact], 40)).toMatchObject({ discarded: true });
    expect(asked).toEqual([{ now: at(40), keys: ["offers", "contact"] }]);
  });

  it("asks of a key of the default category whether the person as a whole is forgotten", async () => {
    const { offers, own, asked, moved } = await setup();
    expect(await moved([own], 40)).toMatchObject({ discarded: true });
    expect(await moved([offers, own], 40)).toMatchObject({ discarded: true });
    expect(asked).toEqual([
      { now: at(40), keys: null },
      { now: at(40), keys: ["offers"] },
      { now: at(40), keys: null },
    ]);
  });

  it("moves it when one of its keys was within its days, asking the retention nothing", async () => {
    const { offers, contact, asked, moved } = await setup();
    expect(await moved([offers, contact], 10)).toMatchObject({ discarded: false });
    expect(await moved([offers], 5)).toMatchObject({ discarded: false });
    expect(asked).toEqual([]);
  });

  it("moves it when the retention would not end its keys, as for a restriction", async () => {
    const { offers, moved } = await setup({ answer: false });
    expect(await moved([offers], 40)).toMatchObject({ discarded: false });
  });

  it("moves it when its category was accepted again since the move, or was never accepted", async () => {
    const { offers, asked, moved } = await setup();
    const again = (name: string): AcceptedCategory | undefined =>
      name === "offers" ? { ...offersRule, acceptedAt: at(41) } : rules.get(name);
    expect(await moved([offers], 40, again)).toMatchObject({ discarded: false });
    expect(await moved([offers], 40, () => undefined)).toMatchObject({ discarded: false });
    expect(asked).toEqual([]);
  });

  it("leaves where it is one that does not move, and one sealed by a store that judges nothing", async () => {
    const stays = await setup();
    const { offers } = stays;
    expect(
      await stays.keys.event("ana", "offers", 1, {
        from: [offers.fingerprint],
        acceptedAt: at(40),
        ruleOf: (name) => rules.get(name),
      }),
    ).toMatchObject({ discarded: false, key: { fingerprint: offers.fingerprint } });
    expect(stays.asked).toEqual([]);
    const blind = await setup({ due: false });
    expect(await blind.moved([blind.offers], 40)).toMatchObject({ discarded: false });
  });

  const ruleOf = (name: string): AcceptedCategory | undefined => rules.get(name);

  // Of the moves its database made of it before the one that brings it here.
  const goneBy = (
    ...moves: readonly (readonly [string, number])[]
  ): Pick<SealedBefore, "made"> => ({
    made: () => moves.map(([category, day]) => ({ category, acceptedAt: at(day) })),
  });

  it("moves on one that was within its days at every move that may have ended it, in the category it was in then", async () => {
    const { offers, moved, keys, noted } = await setup();
    const past = ["offers", 40] as const;
    const within = ["contact", 20] as const;
    expect(await moved([offers], 40, ruleOf, "e-1", goneBy(within))).toMatchObject({
      discarded: false,
    });
    expect(await moved([offers], 40, ruleOf, "e-1", goneBy())).toMatchObject({ discarded: false });
    await keys.noteMoves();
    expect(await noted()).toEqual({});
    expect(await moved([offers], 40, ruleOf, "e-1", goneBy(within, past))).toMatchObject({
      discarded: true,
    });
  });

  it("ends one of a person who asked to be forgotten, or whom a request applied again forgets", async () => {
    const forgotten = async (reason: string | undefined, requested = false) => {
      const { offers, moved, storage } = await setup({ requested });
      if (reason !== undefined) {
        await storage.eventStore.append({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "ana",
          expectedVersion: 0,
          events: [
            pendingEvent({
              id: "forgotten",
              aggregateType: BOUNDA_AGGREGATE,
              aggregateId: "ana",
              version: 1,
              type: PERSONAL_DATA_FORGOTTEN_EVENT,
              payload: { personId: "ana", reason, categories: ["contact"], retained: [] },
            }),
          ],
        });
      }
      return (await moved([offers], 40, ruleOf, "e-1", goneBy())).discarded;
    };
    expect(await forgotten(undefined)).toBe(false);
    expect(await forgotten("retention")).toBe(false);
    expect(await forgotten("requested")).toBe(true);
    expect(await forgotten("objection")).toBe(true);
    expect(await forgotten(undefined, true)).toBe(true);
  });

  it("ends one nothing says so of, or with a category accepted again since such a move", async () => {
    const { offers, contact, moved } = await setup();
    const ends = { discarded: true };
    const within = goneBy(["contact", 20]);
    expect(await moved([offers], 40, ruleOf, "e-1", { made: () => null })).toMatchObject(ends);
    const again = (name: string): AcceptedCategory | undefined =>
      name === "contact"
        ? { ...(rules.get(name) as AcceptedCategory), acceptedAt: at(21) }
        : rules.get(name);
    expect(await moved([offers], 40, again, "e-1", within)).toMatchObject(ends);
    expect(await moved([offers], 40, again, "e-1", goneBy(["nowhere", 20]))).toMatchObject(ends);
    // Of keys of several categories, each went its own way.
    expect(await moved([offers, contact], 40, ruleOf, "e-1", within)).toMatchObject(ends);
  });

  it("asks of its moves by what the ledger told it", async () => {
    const { offers, moved } = await setup();
    const asked: unknown[][] = [];
    await moved([offers], 40, ruleOf, "e-1", {
      made: (...args) => {
        asked.push(args);
        return [];
      },
    });
    expect(asked).toEqual([
      ["offers", "ana", { names: expect.any(Function), complete: expect.any(Function) }],
    ]);
    const [, , nothing] = asked[0] as Parameters<NonNullable<SealedBefore["made"]>>;
    expect([nothing.names(at(0), "ana", "e-1", []), nothing.complete(at(0))]).toEqual([
      false,
      false,
    ]);
  });

  it("tells the declaration what each move ended, each value once, under the fields it was of", async () => {
    const { offers, contact, keys, moved, storage } = await setup();
    const place = { categories: ["census"], acceptedAt: at(40), ended: 0 };
    const held = async () => (await storage.acceptedDeclaration.get())?.fields;
    await storage.transact(({ acceptedDeclaration }) =>
      acceptedDeclaration.put({
        categories: {},
        fields: { a: place, b: place, c: { ...place, acceptedAt: at(41) } },
      }),
    );
    const sum = (...values: readonly (readonly [string, string])[]) =>
      addEnded(
        0,
        values.map(([category, record]) => endedDigest("ana", category, record)),
      );
    await moved([offers, contact], 40, ruleOf, "e-1", { field: "a" });
    await moved([offers], 40, ruleOf, "e-2", { field: "a" });
    await moved([contact], 40, ruleOf, "e-3", { field: "b" });
    await keys.noteMoves(new Set(["e-3"]));
    const first = sum(["offers", "e-1"], ["contact", "e-1"], ["offers", "e-2"]);
    expect(await held()).toEqual({
      a: { ...place, ended: first, own: true },
      b: { ...place, ended: first },
      c: { ...place, acceptedAt: at(41) },
    });
    // Another field of a record already told, and one it takes in from the ledger, which no key names.
    await moved([offers], 40, ruleOf, "e-1", { field: "b" });
    await moved([offers], 40, ruleOf, "e-4", { field: "b", fromLedger: true });
    await keys.noteMoves();
    const second = addEnded(first, [endedDigest("ana", "offers", "e-4")]);
    expect(await held()).toMatchObject({
      a: { ended: second, own: true },
      b: { ended: second, own: true },
    });
  });

  it("notes on each key the records it ended, beside those noted before, once they are written", async () => {
    const { offers, contact, keys, moved, noted } = await setup();
    await moved([offers, contact], 40, ruleOf, "e-2");
    await moved([offers], 40, ruleOf, "e-3");
    expect(await noted()).toEqual({});
    await keys.noteMoves(new Set(["e-3"]));
    const ended = (category: string, day: number, ...records: readonly string[]) => ({
      acceptedAt: at(day),
      category,
      records,
    });
    expect(await noted()).toEqual({
      offers: [ended("offers", 40, "e-2")],
      contact: [ended("contact", 40, "e-2")],
    });
    await keys.noteMoves();
    expect((await noted()).offers).toEqual([ended("offers", 40, "e-2")]);
    await moved([offers], 40, ruleOf, "e-3");
    await keys.noteMoves();
    expect((await noted()).offers).toEqual([ended("offers", 40, "e-2", "e-3")]);
  });

  it("names no record that holds another value of the category the move took on", async () => {
    const { offers, contact, keys, moved, noted } = await setup();
    await moved([offers], 40);
    await moved([offers, contact], 10);
    await moved([offers], 40, () => undefined);
    await keys.noteMoves();
    expect(await noted()).toEqual({});
    await moved([offers], 40);
    await keys.noteMoves();
    expect(await noted()).toEqual({
      offers: [{ acceptedAt: at(40), category: "offers", records: ["e-1"] }],
    });
  });

  it("ends it by a move taken in from the ledger too, noting nothing", async () => {
    const { offers, contact, keys, moved, noted } = await setup();
    const told = { fromLedger: true } as const;
    expect(await moved([offers], 40, ruleOf, "e-1", told)).toMatchObject({ discarded: true });
    await keys.noteMoves();
    expect(await noted()).toEqual({});
    // Nor by one of its own when the record holds another value which that move took on.
    await moved([offers], 40);
    await moved([offers, contact], 40, () => undefined, "e-1", told);
    await keys.noteMoves();
    expect(await noted()).toEqual({});
  });

  describe("notes on the key a value goes to where it was", () => {
    const address = "event:customer.Ordered:address";
    const originsOf = async (storage: Awaited<ReturnType<typeof setup>>["storage"]) =>
      Object.fromEntries(
        (await storage.personalKeys.list("ana")).flatMap(({ category, origins }) =>
          origins === undefined ? [] : [[category, origins]],
        ),
      );
    // A value of the address sealed under those keys, taken to the category on day 1.
    const taking = async (
      { keys }: Pick<Awaited<ReturnType<typeof setup>>, "keys">,
      category: string,
      from: readonly string[],
      { record = "e-1", field = address, into, ...told }: Partial<SealedBefore> = {},
    ) =>
      keys.event("ana", category, 1, {
        ...told,
        into: into ?? { field, record },
        from,
        acceptedAt: at(1),
        ruleOf,
      });

    it("once it is written, and nowhere for one that stays", async () => {
      const made = await setup();
      const { offers, contact, keys, storage } = made;
      await taking(made, "census", [offers.fingerprint]);
      await taking(made, "contact", [contact.fingerprint], { record: "e-2" });
      expect(await originsOf(storage)).toEqual({});
      await keys.noteMoves(new Set(["e-1"]));
      expect(await originsOf(storage)).toEqual({});
      await taking(made, "census", [offers.fingerprint]);
      await keys.noteMoves();
      expect(await originsOf(storage)).toEqual({
        census: [{ category: "census", field: address, from: [offers.fingerprint] }],
      });
    });

    it("as `null` for one that was in the clear", async () => {
      const made = await setup();
      await taking(made, "contact", []);
      await made.keys.noteMoves();
      expect(await originsOf(made.storage)).toEqual({
        contact: [{ category: "contact", field: address, from: [null] }],
      });
    });

    it("with every key it had on the way, which the one it leaves says no more", async () => {
      const made = await setup();
      const { offers, contact, keys, storage } = made;
      await taking(made, "contact", []);
      await taking(made, "contact", [offers.fingerprint], {
        field: "event:customer.Ordered:email",
      });
      await keys.noteMoves();
      await taking(made, "census", [contact.fingerprint], { record: "e-2" });
      await keys.noteMoves();
      expect(await originsOf(storage)).toEqual({
        contact: [
          {
            category: "contact",
            field: "event:customer.Ordered:email",
            from: [offers.fingerprint],
          },
        ],
        census: [{ category: "census", field: address, from: [null, contact.fingerprint] }],
      });
    });

    it("with the keys a reseal replaced by the one it leaves", async () => {
      const made = await setup();
      const { offers, keys, storage } = made;
      const anew = await newStoredKey();
      expect(await storage.personalKeys.supersede("ana", offers, { ...anew, at: at(1) })).toBe(
        true,
      );
      await taking(made, "census", [offers.fingerprint]);
      await keys.noteMoves();
      const { census } = await originsOf(storage);
      expect(new Set(census?.[0]?.from)).toEqual(new Set([offers.fingerprint, anew.fingerprint]));
    });

    it("under the name it has now, when what holds it had it under another", async () => {
      const made = await setup();
      const { offers, contact, keys, storage } = made;
      const addr = "event:customer.Ordered:addr";
      const into = { field: address, formerly: [addr], record: "e-1" };
      await taking(made, "contact", [offers.fingerprint], { field: addr });
      await keys.noteMoves();
      // Written again in its current shape, where its field did not move.
      await taking(made, "contact", [contact.fingerprint], { into });
      await keys.noteMoves();
      expect(await originsOf(storage)).toEqual({
        contact: [{ category: "contact", field: address, from: [offers.fingerprint] }],
      });
      await taking(made, "contact", [offers.fingerprint], { field: addr });
      await taking(made, "census", [contact.fingerprint], { into });
      await keys.noteMoves();
      const { contact: left, census } = await originsOf(storage);
      expect(left).toBeUndefined();
      expect(census).toMatchObject([{ field: address }]);
      expect(new Set(census?.[0]?.from)).toEqual(
        new Set([offers.fingerprint, contact.fingerprint]),
      );
    });

    it("but not that, when the ledger told the move: only what its key said already", async () => {
      const made = await setup();
      const { offers, contact, keys, moved, storage } = made;
      await taking(made, "census", [offers.fingerprint], { fromLedger: true });
      // Nor when the database accepted no such field.
      await moved([offers], 1);
      await keys.noteMoves();
      expect(await originsOf(storage)).toEqual({});
      await taking(made, "contact", []);
      await keys.noteMoves();
      await taking(made, "census", [contact.fingerprint], { fromLedger: true });
      await keys.noteMoves();
      expect(await originsOf(storage)).toEqual({
        census: [{ category: "census", field: address, from: [null] }],
      });
    });
  });

  it("names no more records of a person, over all their keys, than one entry holds", async () => {
    const { offers, contact, noted, storage } = await setup();
    const records = Array.from({ length: 9_999 }, (_, index) => `a-${index}`).sort();
    const before = { acceptedAt: at(40), category: "offers", records };
    await storage.personalKeys.noteEnded("ana", offers.fingerprint, [before]);
    const end = async (from: readonly StoredPersonalKey[], ...ended: readonly string[]) => {
      const keys = createResealKeys({
        transaction: storage,
        keys: keysOver(storage.personalKeys),
        due: async () => true,
      });
      for (const record of ended) {
        await keys.event("ana", "census", 1, {
          record,
          from: from.map(({ fingerprint }) => fingerprint),
          acceptedAt: at(40),
          ruleOf,
        });
      }
      await keys.noteMoves();
    };
    await end([contact], "b-1", "b-2");
    await end([offers], "b-1", "b-2");
    expect(await noted()).toEqual({ offers: [before] });
    await end([contact], "b-1");
    await end([offers], "b-1");
    // One it names already takes no more.
    await end([contact], "b-1");
    expect(await noted()).toEqual({
      offers: [before],
      contact: [{ acceptedAt: at(40), category: "contact", records: ["b-1"] }],
    });
  });
});
