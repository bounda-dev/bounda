import { describe, expect, it } from "vitest";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  LedgerRestriction,
} from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { CategoryAheadError, ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { unrecordedCategories } from "../test-support.ts";
import { entryAgain } from "./applied-record.ts";
import { buildPersonalCategories, type PersonalCategories } from "./categories.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { createForgetIntentions } from "./intention.ts";
import { landingLedger as formerLanding } from "./landing.ts";
import {
  createForgetLedgerReconciliation,
  FORGET_LEDGER_GRACE_MS,
  NEVER_DUE,
} from "./reconciliation.ts";
import {
  type LiftRestrictionPayload,
  liftAnnounced,
  restrictAgain,
  unrestrictProcessing,
} from "./restriction.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

// Person p. On the database that went on: r0 (legal-claims) at -4h; A, r0's lift announced, at
// -3h, due at A_AT; R asked at -2h, whose commit called A off. Beside them, r1 (accuracy-contested)
// and a1, its lift announced, due at A1_AT, both before the copy, which R never called off. The
// target at A's time is ["r", "r0"]: r1 lifted, r0 kept by R.
const NOW = new Date("2026-03-01T00:00:00.000Z");
const HOUR = 3_600_000;
const ago = (hours: number): string => new Date(NOW.getTime() - hours * HOUR).toISOString();
const A_AT = new Date(NOW.getTime() + 24 * HOUR).toISOString();
// Before a copy of A carried half a grace ago comes of age.
const A1_AT = new Date(NOW.getTime() + FORGET_LEDGER_GRACE_MS / 4).toISOString();
const CLEAN_AT = new Date(NOW.getTime() + 2 * FORGET_LEDGER_GRACE_MS);
const NO_CATEGORIES = buildPersonalCategories({ module: undefined, retention: null });
const PROFILE = buildPersonalCategories({
  module: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      profile: {
        basis: "consent",
        retention: "30d",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
  retention: null,
});
const written = (change: object): LedgerRestriction => change as LedgerRestriction;
const of = (eventId: string, forgottenAt: string) => ({
  personId: "p",
  eventId,
  forgottenAt,
  categories: null,
  reason: "requested" as const,
});
const restricted = (eventId: string, hours: number, ground: string, category: string | null) => ({
  ...of(eventId, ago(hours)),
  restriction: written({
    type: "ProcessingRestricted",
    payload: {
      personId: "p",
      ground,
      categories: category === null ? null : [category],
      callsOff: [],
      restrictions: [
        { ground, categories: category === null ? null : [category], since: ago(hours) },
      ],
    },
  }),
});
const announced = (
  eventId: string,
  hours: number,
  by: string,
  ground: string,
  category: string | null,
  liftsAt: string,
): ForgetLedgerEntry => ({
  ...of(eventId, ago(hours)),
  restriction: written({
    type: "ProcessingRestrictionLiftAnnounced",
    payload: {
      personId: "p",
      grounds: [ground],
      categories: category === null ? null : [category],
      liftsAt,
      lifts: [{ by, ground, category }],
      replaces: [],
    },
  }),
});
const r1 = restricted("r1", 5, "accuracy-contested", null);
const a1 = announced("a1", 4.5, "r1", "accuracy-contested", null, A1_AT);
const askedR = {
  type: "ProcessingRestricted",
  payload: {
    personId: "p",
    ground: "legal-claims",
    categories: ["default"],
    callsOff: [],
    restrictions: [{ ground: "legal-claims", categories: ["default"], since: ago(2) }],
  },
};
const intention: ForgetLedgerEntry = {
  ...of("r", ago(2)),
  restriction: written(askedR),
  committed: false,
};
// The record of R's application by hand, which does not say the ledger read it committed.
const record: ForgetLedgerEntry = {
  ...of("rec-r", ago(1)),
  restriction: written(askedR),
  appliedAgain: { eventId: "r", forgottenAt: ago(2) },
};
// A copy of `entry` carried half a grace ago, its own entry gone.
const youngCopy = (entry: ForgetLedgerEntry): ForgetLedgerEntry => ({
  ...entryAgain(entry, {
    eventId: `${entry.eventId}-copy`,
    forgottenAt: new Date(NOW.getTime() - FORGET_LEDGER_GRACE_MS / 2).toISOString(),
  }),
  committed: false,
});

interface WorldArgs {
  // What the database holds of p beside r1 and a1: r0 alone after a restore, r0 and A without one.
  readonly copy: readonly ForgetLedgerEntry[];
  readonly inForce: readonly ForgetLedgerEntry[];
  readonly former: readonly ForgetLedgerEntry[];
  readonly formerDown?: boolean;
}

const world = async ({ copy, inForce, former: held, formerDown = false }: WorldArgs) => {
  const clock = createFixedClock(NOW);
  const ids = createSequentialIdGenerator();
  const storage = await memory().createStorage();
  for (const entry of [r1, a1, ...copy]) {
    await restrictAgain({
      storage,
      ids,
      clock,
      concurrencyRetries: 3,
      entry: entry as typeof r1,
      addressOf: (address) => address,
    });
  }
  const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
  for (const entry of inForce) await ledger.append([entry]);
  const former = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
  for (const entry of held) await former.append([entry]);
  let down = formerDown;
  // Read by the catch-up as by the reconciliation, failing both while it is down.
  const formerStore: ForgetLedger = {
    ...former,
    read: async (args) => {
      if (down) throw new Error("the former store is down");
      return former.read(args);
    },
    readLanded: async (args) => {
      if (down) throw new Error("the former store is down");
      return former.readLanded(args);
    },
  };
  const formers = async () => ({
    ledgers: [
      {
        ledger: formerStore,
        landing: formerLanding({
          ledger: former,
          checkpoints: () => storage.checkpointStore,
          clock,
        }).landing,
      },
    ],
    failure: null,
  });
  const intentions = createForgetIntentions({
    categories: unrecordedCategories,
    ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
    ids,
    clock,
    logger: silentLogger,
    formers,
  });
  const reconciliationOf = (categories: PersonalCategories) =>
    createForgetLedgerReconciliation({
      ledger,
      formers,
      recipients: NO_RECIPIENTS,
      intentions,
      retentionDue: NEVER_DUE,
      storage,
      ids,
      clock,
      logger: silentLogger,
      concurrencyRetries: 3,
      categories,
      batchSize: 10,
      reconcileEveryMs: 5 * 60_000,
      keepForMs: null,
    });
  const reconciliation = reconciliationOf(NO_CATEGORIES);
  const pass = async (at: Date, categories: PersonalCategories | null = null) => {
    clock.set(at);
    return (categories === null ? reconciliation : reconciliationOf(categories)).reconcile(at);
  };
  // The worker's lift of what `announcement` announced, come due at `at`.
  const lifted = async (announcement: string, at: string) => {
    clock.set(new Date(at));
    for (const due of await storage.scheduler.list()) {
      const payload = due.command.payload as LiftRestrictionPayload;
      if (payload.announcement !== announcement) continue;
      await liftAnnounced({
        storage,
        ids,
        clock,
        logger: silentLogger,
        concurrencyRetries: 3,
        categories: NO_CATEGORIES,
        intentions,
        addressOf: (address) => address,
        personId: "p",
        payload,
        context: { correlationId: "lift", causationId: announcement, depth: 0 },
      });
    }
  };
  const unrestrict = async (at: string) => {
    clock.set(new Date(at));
    await unrestrictProcessing({
      storage,
      ids,
      clock,
      logger: silentLogger,
      concurrencyRetries: 3,
      personId: "p",
      categories: NO_CATEGORIES,
      intentions,
      addressOf: (address) => address,
      options: { notice: "given", ground: "accuracy-contested" },
    });
  };
  // R's `callsOff`, `null` while the database lacks it.
  const callsOffOfR = async (): Promise<readonly string[] | null> => {
    const event = await storage.eventStore.readOne({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "p",
      eventId: "r",
    });
    return event === null ? null : (event.payload as { callsOff: string[] }).callsOff;
  };
  // p's restrictions once every lift scheduled came due, at A's time.
  const atA = async (): Promise<string[]> => {
    clock.set(new Date(A_AT));
    for (const due of await storage.scheduler.list()) {
      const payload = due.command.payload as LiftRestrictionPayload;
      await lifted(payload.announcement, A_AT);
    }
    return (await storage.persons.restrictions("p")).map(({ by }) => by).sort();
  };
  const heal = (): void => {
    down = false;
  };
  return { pass, lifted, unrestrict, callsOffOfR, atA, heal };
};

const r0 = restricted("r0", 4, "legal-claims", null);
const a = announced("a", 3, "r0", "legal-claims", null, A_AT);
// r0 and A over a category only newer code declares.
const r0Profile = restricted("r0", 4, "legal-claims", "profile");
const aProfile = announced("a", 3, "r0", "legal-claims", "profile", A_AT);

type World = Awaited<ReturnType<typeof world>>;
const CATCH_UPS = [
  ["a1's lift comes due", (w: World) => w.lifted("a1", A1_AT)],
  ["unrestrict is called", (w: World) => w.unrestrict(A1_AT)],
] as const;
// R calling A off, and p kept restricted by r0 and R at A's time, r1 lifted.
const KEPT = { callsOff: ["a"], atA: ["r", "r0"] };

describe("the catch-up a lift runs first, after a restore", () => {
  for (const [known, inForce] of [
    ["its intention", [intention]],
    ["the record of its application by hand", [record]],
  ] as const) {
    for (const [how, catchUp] of CATCH_UPS) {
      it(`waits while the former store holding A is down when ${how}, R known by ${known}, and commits A before R once it answers`, async () => {
        const w = await world({ copy: [r0], inForce, former: [a], formerDown: true });
        expect(await w.pass(NOW)).toEqual({ failed: new Error("the former store is down") });
        await expect(catchUp(w)).rejects.toEqual(
          new ForgetLedgerUnavailableError(new Error("the former store is down")),
        );
        expect(await w.callsOffOfR()).toBeNull();
        w.heal();
        await catchUp(w);
        const callsOff = await w.callsOffOfR();
        await w.pass(CLEAN_AT);
        expect({ callsOff, atA: await w.atA() }).toEqual(KEPT);
      });
    }
  }

  for (const [where, args] of [
    ["in the store in force", { inForce: [intention, youngCopy(a)], former: [] }],
    ["in a former store", { inForce: [intention], former: [youngCopy(a)] }],
  ] as const) {
    for (const [how, catchUp] of CATCH_UPS) {
      it(`commits A before R, beside a copy of A carried a moment ago ${where}, both left by the pass, when ${how}`, async () => {
        const w = await world({ copy: [r0], ...args });
        expect(await w.pass(NOW)).toBe(0);
        expect(await w.callsOffOfR()).toBeNull();
        await catchUp(w);
        const callsOff = await w.callsOffOfR();
        await w.pass(CLEAN_AT);
        expect({ callsOff, atA: await w.atA() }).toEqual(KEPT);
      });
    }
  }

  // The reconciliation leaves A for code that declares its category: committed by this code, it
  // would record a category the next start of this code refuses.
  for (const [where, args] of [
    ["in the store in force", { inForce: [intention, aProfile], former: [] }],
    ["in a former store", { inForce: [intention], former: [aProfile] }],
  ] as const) {
    for (const [how, catchUp] of CATCH_UPS) {
      it(`waits for code that declares A's category, A ${where}, both left by the pass, when ${how}, committing neither, and that code calls A off by R`, async () => {
        const w = await world({ copy: [r0Profile], ...args });
        expect(await w.pass(NOW)).toBe(0);
        await expect(catchUp(w)).rejects.toEqual(new CategoryAheadError("profile"));
        expect(await w.callsOffOfR()).toBeNull();
        await w.pass(CLEAN_AT, PROFILE);
        expect({ callsOff: await w.callsOffOfR(), atA: await w.atA() }).toEqual(KEPT);
      });
    }
  }
});

describe("the catch-up a lift runs first, without a restore", () => {
  it("commits R's intention whose commit never happened, calling A off, when unrestrict is called before the next pass, every store answering", async () => {
    const w = await world({ copy: [r0, a], inForce: [a, intention], former: [] });
    await w.unrestrict(A1_AT);
    const callsOff = await w.callsOffOfR();
    await w.pass(CLEAN_AT);
    expect({ callsOff, atA: await w.atA() }).toEqual(KEPT);
  });
});
