import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import { NotFoundError } from "../../contracts/errors.ts";
import type { CallOutcome } from "../../modules/audit.ts";
import type { RestrictionBasis } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import { checked, type RecordAccess, recorded } from "../personal-data/access.ts";
import type { CapturedFailure } from "../reproduction/reproduce.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import type { RestoreVouch } from "./restore-settlement.ts";

export interface CreateReproductionsArgs {
  // As given: the replay builds an app of its own from it.
  readonly registry: Registry;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly written: Pick<GuardedStorage, "deadLetterStore">;
  /**
   * The events in the shape they are stored in, with their personal fields opened.
   */
  readonly opened: Pick<EventStore, "load" | "readByPerson" | "firstPositions">;
  readonly aggregates: AggregatesRuntime;
  readonly storage: Pick<AppStorage, "personalKeys" | "persons">;
  /**
   * The basis the letter's handler declares it processes restricted data on.
   */
  readonly basisOf: (letter: StoredDeadLetter) => RestrictionBasis | undefined;
  readonly vouch: RestoreVouch;
  readonly recordAccess: RecordAccess;
}

export interface CreateReproductionsFunction {
  (args: CreateReproductionsArgs): (letterId: string) => Promise<CapturedFailure>;
}

export const createReproductions: CreateReproductionsFunction =
  ({ registry, env, tenant, written, opened, aggregates, storage, basisOf, vouch, recordAccess }) =>
  async (id) => {
    const persons = new Set<string>();
    const record = (outcome: CallOutcome, error: unknown): Promise<void> =>
      recordAccess({
        operation: "captureReproduction",
        detail: { letter: id },
        actor: undefined,
        persons,
        outcome,
        error,
      });
    const { vouched, letter } = await checked(record, async () => {
      const vouched = await vouch.before();
      const letter = await written.deadLetterStore.get(id);
      if (letter === null) throw runtimeText(new NotFoundError(`Dead letter "${id}" not found`));
      return { vouched, letter };
    });
    return recorded(record, async () => {
      // Loaded when asked for: it brings the test app, which no other work of an app needs.
      const { reproduce } = await import("../reproduction/reproduce.ts");
      const captured = await reproduce({
        letter,
        registry,
        env,
        tenant,
        eventStore: opened,
        aggregates,
        keys: storage.personalKeys,
        persons: storage.persons,
        basis: basisOf(letter),
        read: persons,
      });
      await vouched();
      return captured;
    });
  };
