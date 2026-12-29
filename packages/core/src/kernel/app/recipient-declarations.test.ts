import { describe, expect, it } from "vitest";
import type { StorageTransaction } from "../../adapter/adapter.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError, ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import { localPendingRecipients } from "../recipients/pending.ts";
import type { KnownRecipient } from "../recipients/recipient-ledger.ts";
import {
  type CreateRecipientDeclarationsArgs,
  createRecipientDeclarations,
} from "./recipient-declarations.ts";

const MAILER = { port: "customer.mailer", implementation: "brevo", categories: ["contact"] };

const LOST: KnownRecipient = {
  ...MAILER,
  implementation: "mailchimp",
  presumed: true,
};

const MAILER_RUNTIME = {
  port: MAILER.port,
  categories: MAILER.categories,
  recipient: { implementation: MAILER.implementation },
  implementations: new Map([[MAILER.implementation, null]]),
  formerImplementations: new Map(),
  formerly: [],
};

const RECIPIENTS = {
  all: [MAILER_RUNTIME],
  byPort: { [MAILER.port]: MAILER_RUNTIME },
} as unknown as RecipientsRuntime;

// The declarations of an app whose mailer is Brevo, on a database beside a ledger that tells what
// `lost` does.
const declarations = async (
  lost: () => Promise<readonly KnownRecipient[]>,
  over: Partial<CreateRecipientDeclarationsArgs> = {},
) => {
  const storage = await memory().createStorage();
  const logged: string[] = [];
  const recorded: string[][] = [];
  const asked = { lost: 0 };
  const declaring = createRecipientDeclarations({
    recipients: RECIPIENTS,
    categories: { of: () => ({}) as never },
    written: {
      ...storage,
      transact: (work: (transaction: StorageTransaction) => Promise<unknown>) =>
        storage.transact(work),
    } as unknown as CreateRecipientDeclarationsArgs["written"],
    opened: storage,
    hierarchy: null,
    pendingDeclarations: localPendingRecipients(),
    pendingWriters: { writePending: async () => true },
    recordedCategories: ["contact"],
    ledger: {
      known: async () => {
        asked.lost += 1;
        return lost();
      },
      record: async (declared) => {
        recorded.push(declared.map(({ implementation }) => String(implementation)));
      },
    },
    tenant: "acme",
    ids: createSequentialIdGenerator(),
    clock: createFixedClock(new Date("2026-03-01T00:00:00.000Z")),
    logger: {
      ...silentLogger,
      warn: (message) => logged.push(message),
      error: (message) => logged.push(message),
    },
    ...over,
  });
  return {
    storage,
    declaring,
    logged,
    recorded,
    asked,
    held: async () => (await storage.recipients.declared()).map((row) => row.implementation),
  };
};

const down = async (): Promise<never> => {
  throw new ForgetLedgerUnavailableError(new Error("down"));
};

describe("the declarations of recipients", () => {
  it("write nothing while the ledger is down at the start, and what it lost once it is asked for", async () => {
    let up = false;
    const { declaring, held, logged, recorded } = await declarations(async () =>
      up ? [LOST] : down(),
    );
    const declared = await declaring.declare({ frozen: false });
    expect(declared.map(({ implementation }) => implementation)).toEqual(["brevo"]);
    expect(await held()).toEqual([]);
    expect(logged).toEqual([
      "the forget ledger could not be read for the recipients a restore lost yet",
    ]);
    await expect(declaring.current()).rejects.toThrow(ForgetLedgerUnavailableError);
    up = true;
    await declaring.current();
    expect(await held()).toEqual(["brevo", "mailchimp"]);
    expect(recorded).toEqual([["brevo", "mailchimp"]]);
  });

  it("of a frozen tenant wait for no thaw while the ledger is down, and are written with those it lost at the first pass after", async () => {
    let up = false;
    const added: string[][] = [];
    const { declaring, held } = await declarations(async () => (up ? [LOST] : down()), {
      hierarchy: {} as never,
      pendingDeclarations: {
        ...localPendingRecipients(),
        add: async ({ ports }) => {
          added.push(ports.map(({ implementation }) => String(implementation)));
        },
      },
    });
    await declaring.declare({ frozen: true });
    await declaring.settle();
    expect(added).toEqual([]);
    expect(await held()).toEqual([]);
    up = true;
    await declaring.settle();
    expect(await held()).toEqual(["brevo", "mailchimp"]);
  });

  it("are left for whom a forgetting asks when the ledger is down as the database is restored under the app", async () => {
    let answer: () => Promise<readonly KnownRecipient[]> = async () => [];
    const { declaring, held, logged, asked } = await declarations(() => answer());
    await declaring.declare({ frozen: false });
    await declaring.current();
    expect(asked.lost).toBe(1);
    answer = down;
    await declaring.restored();
    expect(logged).toEqual([
      "the recipients could not be declared again in the database restored yet",
    ]);
    await expect(declaring.current()).rejects.toThrow(ForgetLedgerUnavailableError);
    answer = async () => [LOST];
    await Promise.all([declaring.current(), declaring.current()]);
    expect(asked.lost).toBe(4);
    expect(await held()).toEqual(["brevo", "mailchimp"]);
  });

  it("are made again for a restore found while those of the one before are under way", async () => {
    const waiting: (() => void)[] = [];
    let held = false;
    const { declaring, asked } = await declarations(async () => {
      if (held) await new Promise<void>((resume) => waiting.push(resume));
      return [];
    });
    await declaring.declare({ frozen: false });
    held = true;
    const first = declaring.restored();
    await expect.poll(() => waiting.length).toBe(1);
    const second = declaring.restored();
    held = false;
    waiting[0]?.();
    await Promise.all([first, second]);
    expect(asked.lost).toBe(3);
  });

  it("are none of a tenant forgotten meanwhile", async () => {
    const { declaring, storage, held, asked } = await declarations(async () => [LOST]);
    await storage.fence.set({
      state: "forgotten",
      tenant: "acme",
      since: "2026-03-01T00:00:00.000Z",
    });
    await declaring.restored();
    expect(await held()).toEqual([]);
    expect(asked.lost).toBe(0);
  });

  it("refuse what a frozen tenant's copy lost when there is nowhere to keep it until the thaw", async () => {
    const { declaring, held } = await declarations(async () => [LOST]);
    await expect(declaring.declare({ frozen: true })).rejects.toThrow(ConfigurationError);
    expect(await held()).toEqual([]);
  });

  it("stand, and say so, when the ledger does not take them", async () => {
    const { declaring, held, logged } = await declarations(async () => [], {
      ledger: { known: async () => [], record: down },
    });
    await declaring.declare({ frozen: false });
    expect(await held()).toEqual(["brevo"]);
    await declaring.settle();
    expect(logged).toEqual([
      "the forget ledger did not take the recipients the database declares yet",
    ]);
  });

  it("are written in the ledger at the passes until it took them", async () => {
    let refuses = true;
    let recorded = 0;
    const { declaring } = await declarations(async () => [], {
      ledger: {
        known: async () => [],
        record: async () => {
          if (refuses) throw new Error("no marks");
          recorded += 1;
        },
      },
    });
    await declaring.declare({ frozen: false });
    await declaring.settle();
    refuses = false;
    await declaring.settle();
    await declaring.settle();
    expect(recorded).toBe(1);
  });

  it("of a frozen tenant are added to what waits for its thaw, again once it is restored, and written in the ledger after", async () => {
    const added: unknown[] = [];
    const { declaring, storage, recorded, held } = await declarations(async () => [], {
      hierarchy: {} as never,
      pendingDeclarations: {
        ...localPendingRecipients(),
        add: async ({ ports }) => {
          added.push(ports.map(({ implementation }) => implementation));
        },
      },
    });
    const since = "2026-03-01T00:00:00.000Z";
    await storage.fence.set({ state: "frozen", tenant: "acme", since });
    await declaring.declare({ frozen: true });
    await declaring.restored();
    expect(added).toEqual([["brevo"], ["brevo"]]);
    expect(await held()).toEqual([]);
    expect(recorded).toEqual([]);
    await declaring.settle();
    await declaring.settle();
    expect(recorded).toEqual([[]]);
  });

  it("refuse the start a port still to be told that the app has not, though the ledger is down", async () => {
    const { declaring, storage } = await declarations(down);
    await storage.recipients.declare([{ ...MAILER, port: "customer.gone" }], 4, "t");
    await expect(declaring.declare({ frozen: false })).rejects.toThrow(ConfigurationError);
  });

  it("say which ports the copy lost that the app has not", async () => {
    const warned: unknown[] = [];
    const { declaring, held } = await declarations(
      async () => [{ ...LOST, port: "customer.gone" }],
      { logger: { ...silentLogger, warn: (_, data) => warned.push(data) } },
    );
    await declaring.declare({ frozen: false });
    expect(warned).toEqual([{ ports: ["customer.gone"] }]);
    expect(await held()).toEqual(["brevo"]);
  });

  it("need no ledger", async () => {
    const { declaring, held } = await declarations(async () => [LOST], { ledger: null });
    await declaring.declare({ frozen: false });
    await declaring.restored();
    expect(await held()).toEqual(["brevo"]);
  });
});
