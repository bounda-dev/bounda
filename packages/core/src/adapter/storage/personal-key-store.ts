import type { EndedMove } from "./ended-moves.ts";
import type { Hold } from "./hold.ts";
import type { KeyOrigin } from "./key-origins.ts";

/**
 * The category of a field marked `personal` without one: what every personal field was before
 * categories existed, and what a store fills in for a key or an envelope that names none.
 */
export const DEFAULT_PERSONAL_CATEGORY: "default" = "default";

/**
 * A person's key as the key store keeps it: the key, as opaque text the kernel chooses; its
 * fingerprint, which names the key without revealing it and stays the same however the key is
 * wrapped; and the id of the key it is wrapped under, `null` for a key kept unwrapped.
 */
export interface StoredPersonalKey {
  readonly key: string;
  readonly fingerprint: string;
  readonly kid: string | null;
}

/**
 * One of a person's keys, as `list` hands it out: the category it seals, the key, when it was
 * kept past a forgetting under an erasure exemption (`null` while it is in force), and the last
 * activity of the person recorded on it (`null` before any), which a key kept past a forgetting
 * stops following.
 */
export interface HeldPersonalKey {
  readonly category: string;
  readonly key: StoredPersonalKey;
  readonly retainedSince: string | null;
  readonly lastActiveAt: string | null;
  /**
   * Only for a key a reseal superseded and has not destroyed yet, which `find` alone hands out:
   * the fingerprint of the key that took its place, whose category, retention and activity it
   * reads with.
   */
  readonly successor?: string;
  /**
   * What the moves of fields to another category ended of what the key sealed, as `noteEnded`
   * recorded it. Left out while there is nothing.
   */
  readonly endedMoves?: readonly EndedMove[];
  /**
   * Where the values it seals were before their fields moved to its category, as `noteOrigins`
   * recorded it. Left out while there is nothing.
   */
  readonly origins?: readonly KeyOrigin[];
}

/**
 * A person, one of their keys and the category it seals, and the wait the rotation set after it
 * could not rewrap that key, `null` when none is set.
 */
export interface PersonalKeyRow {
  readonly person: string;
  readonly category: string;
  readonly key: StoredPersonalKey;
  readonly hold: Hold | null;
}

/**
 * A key a category's retention may destroy: the person, the key, and the wait the retention set
 * after it could not destroy it, `null` when none is set.
 */
export interface DueKey extends Omit<PersonalKeyRow, "key"> {
  readonly fingerprint: string;
  readonly lastActiveAt: string;
  readonly retainedSince: string | null;
}

/**
 * The key `supersede` puts in the place of another, and when, as an ISO timestamp.
 */
export interface SupersedingKey extends StoredPersonalKey {
  readonly at: string;
}

/**
 * A key wrapped anew: its text and the id of the key it is now wrapped under.
 */
export type RewrappedKey = Pick<StoredPersonalKey, "key" | "kid">;

export interface ListWrappedUnderArgs {
  /**
   * The ids of the wrapping keys to list the keys of; `null` lists the keys kept unwrapped.
   */
  readonly kids: readonly (string | null)[];
  /**
   * Leaves out the keys held past it; holds are not looked at when omitted.
   */
  readonly releasedBy?: Date;
  readonly limit: number;
}

export interface NextKeyHoldEndArgs extends Pick<ListWrappedUnderArgs, "kids"> {
  /**
   * Only the holds that end after it.
   */
  readonly after: Date;
}

export interface RetainKeyArgs {
  /**
   * When the forgetting kept it, as an ISO timestamp.
   */
  readonly since: string;
  /**
   * The person's last activity as the forgetting found it, which the key keeps from then on.
   */
  readonly lastActiveAt: string;
}

export interface ListDueArgs {
  readonly category: string;
  /**
   * Only the keys last active at or before it; every one when omitted.
   */
  readonly activeBefore?: Date | undefined;
  /**
   * Leaves out the keys held past it; holds are not looked at when omitted.
   */
  readonly releasedBy?: Date | undefined;
  readonly limit: number;
}

/**
 * Which retained keys `listRetained` lists.
 */
export interface ListRetainedArgs {
  /**
   * Leaves out the keys of these categories: those an erasure exemption still keeps.
   */
  readonly except: readonly string[];
  /**
   * Leaves out the keys held past it; holds are not looked at when omitted.
   */
  readonly releasedBy?: Date | undefined;
  readonly limit: number;
}

/**
 * Which holds of retained keys `nextRetainedHoldEnd` looks at: those of the keys `listRetained`
 * lists with the same `except`.
 */
export interface NextRetainedHoldEndArgs {
  readonly except: readonly string[];
  /**
   * Only the holds that end after it.
   */
  readonly after: Date;
}

export interface NextDueHoldEndArgs {
  readonly category: string;
  /**
   * Only the holds that end after it.
   */
  readonly after: Date;
}

/**
 * A person whose personal data a state holds in the clear, with the fingerprint of the key it was
 * read under; `null` when it was read from events not sealed yet, staged by the same unit of work.
 * `retained` when that key was kept past a forgetting when it was read: such a read holds while
 * the key is kept, where one made while the key was in force holds only while it still is. A
 * person forgotten and given a new key since holds another fingerprint, so what the state holds
 * of them must not be written back.
 */
export interface KeyedPerson {
  readonly person: string;
  readonly fingerprint: string | null;
  readonly retained?: true;
}

/**
 * A personal value as it is stored: the ciphertext, its nonce, the person whose key opens it, the
 * category of that key, absent for the default one, and the fingerprint of the key, so a value
 * sealed under a key the person no longer has is told from one their current key opens.
 */
export interface PersonalEnvelope {
  readonly person: string;
  readonly category?: string;
  readonly key: string;
  readonly iv: string;
  readonly data: string;
  /**
   * `true` for a value a redaction sealed for good, under a key no one keeps.
   */
  readonly redacted?: true;
  /**
   * The other categories the value, or what it was made of, was sealed in before it was brought to
   * this one; left out where there is none.
   */
  readonly before?: readonly string[];
}

/**
 * A stored value that holds personal data: nothing but the envelope, under a key no schema field
 * takes. What an event's or a command's marked field holds in the store, and what a dead letter
 * holds for the text of an error.
 */
export interface SealedValue {
  readonly $personal: PersonalEnvelope;
}

/**
 * A page of the records that name a person, by the key each store orders them by: those after
 * `after` when given, at most `limit` of them when given.
 */
export interface ListByPersonArgs {
  readonly person: string;
  readonly after?: string | undefined;
  readonly limit?: number | undefined;
}

/**
 * A page of every record of a store, by the key it orders them by: those after `after` when
 * given, at most `limit` of them. Paging by a key no write changes, a record written or removed
 * meanwhile cannot make another one skip a page or repeat.
 */
export interface ScanArgs {
  readonly after?: string | undefined;
  readonly limit: number;
}

export interface KeyedPersonIdFunction {
  (held: KeyedPerson): string;
}

// Two entries for one person under two keys are two entries, never merged.
export const keyedPersonId: KeyedPersonIdFunction = ({ person, fingerprint }) =>
  JSON.stringify([person, fingerprint]);

export interface NamesPersonFunction {
  (
    row: { readonly persons?: readonly KeyedPerson[] },
    person: string,
    keep?: readonly string[],
  ): boolean;
}

/**
 * Whether the row names the person under a key outside `keep`, or read in the clear: what
 * `forget` removes, for a store that filters its rows itself.
 */
export const namesPerson: NamesPersonFunction = (row, person, keep = []) =>
  row.persons?.some(
    (held) =>
      held.person === person && (held.fingerprint === null || !keep.includes(held.fingerprint)),
  ) ?? false;

/**
 * The keys personal fields are encrypted with: one in force per person and category, and those
 * a forgetting kept past it under an erasure exemption, `retained`. A key is named by the person
 * and its fingerprint.
 *
 * `get` is the key in force for the person and category, `null` when there is none. `find` is the
 * key of that fingerprint, in force or retained, `null` once it is gone. `list` is every key the
 * person holds. `add` stores `key` as the one in force for the person and category unless one is
 * in force already and resolves with the one in force, so two writers that find none keep the
 * same key. `remove` forgets a key and reports whether there was one; what was encrypted with it
 * can never be read again. `retain` keeps a key in force past a forgetting, and reports whether it
 * did: from then on it is no longer in force, and a later `add` for its category stores another.
 * `touch` records the person's last activity on every key of theirs in force, never moving one
 * back.
 *
 * `keep` stores `key` as one a forgetting already kept, as `retain` leaves it, with the `since` and
 * `lastActiveAt` given, whatever keys of the category the person holds, and records the category as
 * `add` does: what a value kept in another category is sealed under once its field moves to this
 * one, so it stays kept and its retention runs from where it ran. It never becomes the key in force,
 * nor changes it. Called inside a transaction, with a new key: one the person already holds under
 * that fingerprint is left as it is, and the call rejects.
 *
 * `noteEnded` records on a key the person holds what fields' moves ended of what it sealed, in place
 * of what it recorded before, and does nothing for a key they do not hold. The record goes on with
 * the key when a forgetting retains it, passes to the key that supersedes it, and goes with it.
 * `noteOrigins` records the same way where the values it seals were before.
 *
 * `listDue` lists, least recently active first, the keys of a category, in force or retained,
 * whose person is not restricted, and `holdDue` sets the hold of one of them, which only the
 * retention reads, while it still records `lastActiveAt`. `nextDueHoldEnd` answers the earliest
 * end of such a hold past `after`, `null` when none is held past it.
 *
 * `listRetained` lists, kept longest first, the keys a forgetting retained whose category is not
 * one of `except`, whose person is not restricted: what no erasure exemption keeps any more, as a
 * category whose basis changed. Their holds are those of `holdDue`, and `nextRetainedHoldEnd`
 * answers the earliest end of one past `after`.
 *
 * `listWrappedUnder` lists, by person, keys wrapped under one of `kids`, and `rewrap` replaces
 * the key `from` of a person with the same key wrapped as `to` says, keeping its fingerprint and
 * clearing its hold, only while the person still holds `from`, and reports whether it did: a key
 * forgotten or replaced meanwhile is never written back. `hold` sets the hold of the key `from` on
 * the same condition, and `nextHoldEnd` answers the earliest end of a hold past `after` among the
 * keys wrapped under one of `kids`, `null` when none is held past it.
 *
 * `supersede` puts a new key in the place of the key `from` of a person, in force or retained as
 * it was, and keeps `from` apart, superseded, only while the person still holds it, and reports
 * whether it did: a reseal replaces every key so, and `find` keeps opening what is still sealed
 * under the old one until `destroySuperseded` destroys them all. A superseded key goes with the
 * key that took its place, by `remove` or `clear`; once destroyed, only its fingerprint stays, as
 * `predecessors` reads it, until then.
 *
 * Stores that keep personal data in the clear, as snapshots do, compare a person's fingerprints
 * with the keys in force in the same statement as they write, so the store must keep them where
 * they can read them.
 */
export interface PersonalKeyStore {
  get(person: string, category: string): Promise<StoredPersonalKey | null>;
  find(person: string, fingerprint: string): Promise<HeldPersonalKey | null>;
  list(person: string): Promise<readonly HeldPersonalKey[]>;
  /**
   * `list` of each of `persons` at once, by person, with the keys a reseal superseded and has not
   * destroyed yet, as `find` hands them out; a person without a key is left out.
   */
  listMany(persons: readonly string[]): Promise<ReadonlyMap<string, readonly HeldPersonalKey[]>>;
  /**
   * The persons who hold a key, in force or kept, each once, by id.
   */
  persons(args: ScanArgs): Promise<readonly string[]>;
  add(person: string, category: string, key: StoredPersonalKey): Promise<StoredPersonalKey>;
  remove(person: string, fingerprint: string): Promise<boolean>;
  retain(person: string, fingerprint: string, args: RetainKeyArgs): Promise<boolean>;
  keep(
    person: string,
    category: string,
    key: StoredPersonalKey,
    args: RetainKeyArgs,
  ): Promise<void>;
  touch(person: string, lastActiveAt: string): Promise<void>;
  noteEnded(person: string, fingerprint: string, endedMoves: readonly EndedMove[]): Promise<void>;
  noteOrigins(person: string, fingerprint: string, origins: readonly KeyOrigin[]): Promise<void>;
  listDue(args: ListDueArgs): Promise<readonly DueKey[]>;
  holdDue(person: string, fingerprint: string, lastActiveAt: string, hold: Hold): Promise<void>;
  nextDueHoldEnd(args: NextDueHoldEndArgs): Promise<Date | null>;
  listRetained(args: ListRetainedArgs): Promise<readonly DueKey[]>;
  nextRetainedHoldEnd(args: NextRetainedHoldEndArgs): Promise<Date | null>;
  listWrappedUnder(args: ListWrappedUnderArgs): Promise<readonly PersonalKeyRow[]>;
  rewrap(person: string, from: StoredPersonalKey, to: RewrappedKey): Promise<boolean>;
  hold(person: string, from: StoredPersonalKey, hold: Hold): Promise<void>;
  nextHoldEnd(args: NextKeyHoldEndArgs): Promise<Date | null>;
  /**
   * How many keys are wrapped under one of `kids`, whatever their holds.
   */
  countWrappedUnder(args: Pick<ListWrappedUnderArgs, "kids">): Promise<number>;
  /**
   * Called inside a transaction, which it takes several statements of.
   */
  supersede(person: string, from: StoredPersonalKey, to: SupersedingKey): Promise<boolean>;
  /**
   * The fingerprints of the keys the person's keys of `fingerprints` superseded, destroyed or not.
   */
  predecessors(person: string, fingerprints: readonly string[]): Promise<readonly string[]>;
  /**
   * How many superseded keys are not destroyed yet.
   */
  countSuperseded(): Promise<number>;
  /**
   * Destroys every superseded key, keeping its fingerprint, and resolves to how many it destroyed.
   */
  destroySuperseded(): Promise<number>;
  /**
   * The ids of the keys every key is wrapped under, each once, `null` among them while a key is
   * kept unwrapped; a superseded key not destroyed yet counts.
   */
  kids(): Promise<readonly (string | null)[]>;
  /**
   * The categories of every key, in force or retained, each once, in order.
   */
  categories(): Promise<readonly string[]>;
  /**
   * Every category the store ever recorded, each once, in order, held or not: those a key was
   * added in, since `add` records its category in the same transaction, and those
   * `recordCategories` recorded; nothing removes one. What a start reads to tell a category the app
   * stopped declaring from one only newer code declares.
   */
  recordedCategories(): Promise<readonly string[]>;
  /**
   * Records each category as `add` records a key's, in the same transaction when called inside
   * one: what a write that names a category with no key, as a restriction or a forgetting does,
   * calls first, so `recordedCategories` names every category the store holds anything of.
   * Recording one again changes nothing.
   */
  recordCategories(categories: readonly string[]): Promise<void>;
  /**
   * Removes every key of every person, and resolves to how many it removed: what forgetting the
   * tenant does, once its own key is gone.
   */
  clear(): Promise<number>;
  /**
   * Clears every key's hold, and resolves to how many it cleared: what the runtime does once the
   * database went back to a copy, whose holds count failures the copy undid.
   */
  releaseHolds(): Promise<number>;
  /**
   * How many keys `listDue` lists with `activeBefore`, whatever their holds.
   */
  countDue(args: Pick<ListDueArgs, "category" | "activeBefore">): Promise<number>;
  /**
   * How many keys `listRetained` lists, whatever their holds.
   */
  countRetained(args: Pick<ListRetainedArgs, "except">): Promise<number>;
  /**
   * Clears the hold of every key `holdDue` held, and resolves to how many it cleared, as
   * `releaseHolds` does for the rotation's.
   */
  releaseDueHolds(): Promise<number>;
}
