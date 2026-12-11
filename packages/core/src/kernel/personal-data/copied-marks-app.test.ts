import { describe, expect, it } from "vitest";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import { createTestApp } from "../../testing/index.ts";
import { type HandBuiltRegistry, stamped } from "../../testing/stamped.ts";
import { isSealed } from "./crypto.ts";

interface Born {
  readonly customerId: string;
  readonly clubId: string;
  readonly born: number;
}

interface Decided {
  readonly command: { readonly payload: Born };
  readonly events: Record<string, (payload: unknown) => unknown>;
}

// Marks on the copies zod makes of a marked schema: `.describe()`, `.meta()` and `.refine()`.
const registry = stamped({
  aggregates: {
    customer: {
      events: {
        customerBorn: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ born: personal(z.number()).describe("the year the customer was born") }),
          evolve: () => ({}),
        },
      },
      commands: {
        registerBirth: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), born: notPersonal(z.number()) }),
            handler: ({ command, events }: Decided) => [
              events.customerBorn?.({ born: command.payload.born }),
            ],
          },
        },
      },
      policies: {},
      processes: {},
    },
    club: {
      events: {
        memberJoined: {
          payload: ({ z, person, personal }: EventPayloadArgs) =>
            z.object({
              customerId: person(z.string()).meta({ title: "the member" }),
              born: personal(z.number()).refine((year) => year === null || year > 1900),
            }),
          evolve: () => ({}),
        },
      },
      commands: {
        join: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                clubId: notPersonal(z.string()),
                customerId: notPersonal(z.string()),
                born: notPersonal(z.number()),
              }),
            handler: ({ command, events }: Decided) => [
              events.memberJoined?.({
                customerId: command.payload.customerId,
                born: command.payload.born,
              }),
            ],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as const satisfies HandBuiltRegistry);

describe("a field whose mark is on a copy zod made of the marked schema", () => {
  it("is stored sealed, exported with its person and forgotten with them", async () => {
    const { app } = await createTestApp({ registry });
    await app.commands.registerBirth({ customerId: "c-1", born: 1990 });
    await app.commands.join({ clubId: "k-1", customerId: "c-1", born: 1990 });
    const stored = await app.events.read();
    expect(stored.map((event) => isSealed((event.payload as { born: unknown }).born))).toEqual([
      true,
      true,
    ]);

    const exported = await app.exportPersonalData("c-1");
    expect(exported.events.map((event) => [event.type, event.data])).toEqual([
      ["CustomerBorn", { born: 1990 }],
      ["MemberJoined", { born: 1990 }],
    ]);

    await app.forget("c-1");
    const forgotten = await app.exportPersonalData("c-1");
    expect(forgotten.events.map((event) => [event.type, event.data])).toEqual([
      ["CustomerBorn", { born: null }],
      ["MemberJoined", { born: null }],
      ["PersonalDataForgotten", {}],
    ]);
    await app.stop();
  });
});
