import type { KeyedPerson, ListByPersonArgs, ScanArgs, SealedValue } from "./personal-key-store.ts";

/**
 * What gave up: a policy or process handler (a delayed policy run included), or a scheduled
 * command, one dispatched with `delay`.
 */
export type DeadLetterKind = "policy" | "process" | "scheduled" | "recipient";

export type DeadLetterErrorType = "terminal" | "retriable_exhausted";

export type DeadLetterStatus = "failed" | "retried" | "discarded";

/**
 * A handler run that gave up, as the store keeps it. `status` is `failed` until an operator
 * retries or discards it. The text of the error is kept sealed under `person`, so no store holds
 * in the clear what a handler quoted of a person; `app.deadLetters` hands the letter out opened,
 * as `DeadLetter`.
 */
export interface StoredDeadLetter {
  readonly id: string;
  readonly kind: DeadLetterKind;
  /**
   * The policy or process name, `order.notifyOnOrderPlaced`, or the scheduled command's type,
   * `PlaceOrder`.
   */
  readonly handler: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  /**
   * The person the failed work names: the one the event names for a policy or process letter,
   * the one the payload names for a scheduled command. `null` for a deadline, or for work that
   * names nobody.
   */
  readonly person: string | null;
  /**
   * Only on process letters: the person the instance's state names, when another than `person`.
   * The error text is sealed under their keys too, since the step read their state, and the
   * letter names them as it names `person`: `listByPerson`, the export, a restriction and a
   * redaction reach it, and a forget leaves it, its text unreadable.
   */
  readonly statePerson?: string;
  /**
   * Only on process letters: the instance the failed step ran for, so a retry or a discard reaches
   * it without routing the event again, which a type the app retired since no longer is.
   */
  readonly instanceId?: string;
  /**
   * Whom else the failed work read data of, besides `person` and `statePerson`, as the aggregates
   * the commands it dispatched loaded: the error text is sealed under their keys too, around the
   * others', since it may quote what it read of them, and the letter names them as it names
   * `statePerson`. Absent when it read nobody else.
   */
  readonly readPersons?: readonly string[];
  readonly errorType: DeadLetterErrorType;
  /**
   * The error's class name, `ValidationError`, or the type of what was thrown when it is no error.
   */
  readonly errorName: string;
  /**
   * The error's `code` when it is a `BoundaError`.
   */
  readonly errorCode?: string;
  /**
   * The error's message, sealed under the keys of `person`, of `statePerson` around them and of
   * each of `readPersons` around those, and in the clear only when the letter names nobody.
   */
  readonly errorMessage: string | SealedValue;
  /**
   * The error's stack when it has one, sealed as `errorMessage` is.
   */
  readonly errorStack?: string | SealedValue;
  readonly attempts: number;
  readonly firstFailedAt: string;
  readonly lastFailedAt: string;
  readonly status: DeadLetterStatus;
  /**
   * When the letter left `failed`, retried or discarded; absent while it is `failed`.
   */
  readonly resolvedAt?: string;
  /**
   * Only on `scheduled` letters: the dropped command's payload, to dispatch it again.
   * Policy and process letters point at a stored event instead.
   */
  readonly payload?: unknown;
  /**
   * Only on `scheduled` letters: the schema version `payload` is written in, which the command's
   * upcasts bring to the current one when it is retried. Absent on a letter filed before Bounda
   * recorded it, which holds version 1.
   */
  readonly schemaVersion?: number;
  /**
   * Only on `scheduled` letters: when the dropped command was scheduled. Absent on a letter filed
   * before Bounda recorded it, or whose entry was stored before Bounda recorded that time.
   */
  readonly scheduledAt?: string;
  /**
   * Only on `scheduled` letters whose payload holds personal fields sealed: whose they are, with
   * the key each is sealed under, as the scheduled command named them. What `forget` removes a
   * letter by: a policy or process letter names nobody here, so a forget leaves it, its instance
   * still waiting for its retry, and its error text reads as `null` from then on.
   */
  readonly persons?: readonly KeyedPerson[];
}

export type NewDeadLetter = Omit<StoredDeadLetter, "status" | "resolvedAt">;

/**
 * What `reseal` writes again of a letter: whom it names and what it holds of them.
 */
export interface ResealedDeadLetter
  extends Pick<
    StoredDeadLetter,
    "person" | "statePerson" | "readPersons" | "errorMessage" | "errorStack" | "payload" | "persons"
  > {
  /**
   * The schema version `payload` is written in, for a scheduled command's payload rewritten in its
   * current shape; the letter keeps its own when left out.
   */
  readonly schemaVersion?: number;
}

/**
 * A dead letter as `app.deadLetters` hands it out: the error's message and stack opened with
 * `person`'s key, `null` once the person was forgotten.
 */
export interface DeadLetter extends Omit<StoredDeadLetter, "errorMessage" | "errorStack"> {
  readonly errorMessage: string | null;
  readonly errorStack?: string | null;
  /**
   * Process letters only: how many steps wait on the instance. While the letter is `failed`, the
   * events parked behind it for its retry to handle; on the letter a retry returns, the steps
   * still waiting because the process failed again, the one it failed on included, so `0` there
   * means the instance resumed, or, for a follow-up of a timed-out instance, that nothing waits.
   * Filled in by `app.deadLetters`, never stored.
   */
  readonly parked?: number;
  /**
   * `true` when the letter names a person whose processing is restricted, or a scheduled
   * command's fields were kept under an erasure exemption, and its error text and fields were left
   * sealed, reading as `null`: asked for with `includeRestricted`, they come out opened. Filled in
   * by `app.deadLetters`, never stored.
   */
  readonly restricted?: true;
}

/**
 * What `listFailed` finds: the `failed` letters of work that names `person`, failed with the
 * error `errorCode`.
 */
export interface ListFailedDeadLettersArgs {
  readonly person: string;
  readonly errorCode: string;
}

/**
 * What `purge` removes: up to `limit` letters resolved at or before `resolvedBy`.
 */
export interface PurgeDeadLettersArgs {
  readonly resolvedBy: Date;
  readonly limit: number;
}

/**
 * What `listHeld` finds: up to `limit` letters resolved at or before `resolvedBy`, after the `id`
 * `after` when given.
 */
export interface ListHeldDeadLettersArgs {
  readonly resolvedBy: Date;
  readonly after?: string | undefined;
  readonly limit: number;
}

/**
 * How many `failed` letters a handler of a kind holds, as `failedByHandler` counts them.
 */
export interface FailedDeadLetters {
  readonly kind: DeadLetterKind;
  readonly handler: string;
  readonly count: number;
}

export interface ListDeadLettersArgs {
  readonly kind?: DeadLetterKind;
  readonly handler?: string;
  readonly status?: DeadLetterStatus;
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * `add` stores a letter as `failed` and resolves to what is stored; adding an `id` again keeps
 * the first letter. `errorMessage` and `errorStack` are kept as they come, text or `SealedValue`,
 * and read back as stored.
 */
export interface DeadLetterStore {
  add(letter: NewDeadLetter): Promise<StoredDeadLetter>;
  get(id: string): Promise<StoredDeadLetter | null>;
  /**
   * The letters that match, oldest `firstFailedAt` first, then by `id`, so a page is the same on
   * every store.
   */
  list(args?: ListDeadLettersArgs): Promise<readonly StoredDeadLetter[]>;
  count(args?: ListDeadLettersArgs): Promise<number>;
  /**
   * The `failed` letters whose `person` and `errorCode` are these, in the order of `list`: what
   * lifting a person's restriction retries.
   */
  listFailed(args: ListFailedDeadLettersArgs): Promise<readonly StoredDeadLetter[]>;
  /**
   * Moves a `failed` letter to `status`, resolved at `at`. Rejects with `DeadLetterSettledError`
   * when the letter is missing or no longer `failed`, so of two retries or discards of one letter
   * only the first changes it.
   */
  updateStatus(id: string, status: DeadLetterStatus, at: Date): Promise<void>;
  remove(id: string): Promise<void>;
  /**
   * Writes the letter's `person`, `statePerson`, `errorMessage`, `errorStack`, `payload` and
   * `persons` as given, one left out as none, and its `schemaVersion` when given, and nothing else
   * of it; a letter the store does not hold is skipped. Only the runtime calls it, for letters filed before their schema marked what
   * they hold.
   */
  reseal(id: string, letter: ResealedDeadLetter): Promise<void>;
  /**
   * The letters that name `person`, in `person`, `statePerson`, `readPersons` or `persons`,
   * whatever their status, by `id`.
   */
  listByPerson(args: ListByPersonArgs): Promise<readonly StoredDeadLetter[]>;
  /**
   * Every letter, whatever its status, by `id`.
   */
  scan(args: ScanArgs): Promise<readonly StoredDeadLetter[]>;
  /**
   * Removes every letter whose `persons` names `person` under a key outside `keep`, or read in
   * the clear, whatever its status, and resolves to them in the order of `list`. Without `keep`,
   * every letter whose `persons` names them. A letter that names the person only in `person`,
   * `statePerson` or `readPersons` stays.
   */
  forget(person: string, keep?: readonly string[]): Promise<readonly StoredDeadLetter[]>;
  /**
   * The earliest `resolvedAt` of the resolved letters that name no person with a restriction,
   * those `purge` removes; `null` when there is none.
   */
  firstResolvedAt(): Promise<Date | null>;
  /**
   * The earliest `resolvedAt` of the resolved letters that name a person with a restriction, in
   * `person`, `statePerson`, `readPersons` or `persons`; `null` when there is none.
   */
  firstHeldAt(): Promise<Date | null>;
  /**
   * Removes the resolved letters `args` names, earliest `resolvedAt` first, but those that name a
   * person with a restriction, checked in the same step, and resolves to how many it removed. A
   * `failed` letter always stays.
   */
  purge(args: PurgeDeadLettersArgs): Promise<number>;
  /**
   * The resolved letters `args` names that name a person with a restriction, those `purge` leaves,
   * by `id`.
   */
  listHeld(args: ListHeldDeadLettersArgs): Promise<readonly StoredDeadLetter[]>;
  /**
   * Removes a resolved letter `listHeld` found, while its `resolvedAt`, `errorMessage` and
   * `persons` are as read and none of `unlessRestricted` has a restriction, checked in the same
   * step; resolves to whether it removed it.
   */
  removeHeld(letter: StoredDeadLetter, unlessRestricted: readonly string[]): Promise<boolean>;
  /**
   * Removes every letter, whatever its status, but those of the event `keepEventId` when given.
   */
  clear(keepEventId?: string): Promise<void>;
  /**
   * How many `failed` letters each handler holds, by `kind`, then `handler`, leaving out those
   * that hold none.
   */
  failedByHandler(): Promise<readonly FailedDeadLetters[]>;
}
