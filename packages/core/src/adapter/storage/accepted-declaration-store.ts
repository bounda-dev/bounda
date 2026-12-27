import type { Retention } from "../../contracts/duration.ts";

/**
 * What decides when the data of a category is destroyed, as the database accepted it at a time.
 */
export interface AcceptedRule {
  /**
   * How long it is kept past the person's last activity, `null` without end.
   */
  readonly retention: Retention | null;
  /**
   * Whether it outlives a forgetting the person asked for.
   */
  readonly survivesRequest: boolean;
  /**
   * Whether it outlives a forgetting after an objection.
   */
  readonly survivesObjection: boolean;
  /**
   * Whether forgetting the tenant destroys it only when told to, as an obligation of law keeps it.
   */
  readonly survivesTenant: boolean;
  /**
   * When the database took this in, as an ISO timestamp.
   */
  readonly acceptedAt: string;
}

/**
 * What decides when the data of a category is destroyed now, and what decided it before.
 */
export interface AcceptedCategory extends AcceptedRule {
  /**
   * Every rule before this one, oldest first: what a forgetting applied again to a restored copy
   * destroyed, and what a move ended, is judged by the rule of then. Left out of a category that
   * never had another.
   */
  readonly before?: readonly AcceptedRule[];
}

/**
 * Where the database accepted the values of a field marked personal to be, and since when.
 */
export interface AcceptedFieldPlace {
  /**
   * The categories its values may be sealed in: those a move to a category that keeps less left
   * them in, until an operator accepts it, then the one the code marks it in.
   */
  readonly categories: readonly string[];
  /**
   * When the database took this in, as an ISO timestamp.
   */
  readonly acceptedAt: string;
  /**
   * The position through which a walk brought the values written before it here; left out while
   * none did.
   */
  readonly walked?: number;
  /**
   * The first and the last position, up to `walked`, between which that walk left events in an
   * older shape, with the newest `version` of their schema among them: no value of one stored in it
   * or before is told as brought here.
   */
  readonly skipped?: { readonly first: number; readonly last: number; readonly version: number };
  /**
   * The positions past `walked` of the events whose values a walk brought here already, while it
   * is halfway through a batch.
   */
  readonly ahead?: readonly number[];
  /**
   * Set where the place before waited for an operator and a copy restored held nothing of it: the
   * field waits no more there, though nobody accepted its move.
   */
  readonly unanswered?: true;
  /**
   * Set where the database took this in from the forget ledger, as a restored copy does what the
   * database it was taken from accepted since, until a walk of its own ends there or further on:
   * what such a move ended is told to it, and it tells nobody, while a database that accepted the
   * move judges by itself, and tells. One stored without it counts as accepted here.
   */
  readonly fromLedger?: true;
  /**
   * Set once a walk brought every value here, one instance's from its first batch to its end, in a
   * database that judged every earlier move of the field itself: `ended` stands for all the values
   * the moves accepted at that time ended.
   */
  readonly whole?: true;
  /**
   * A digest of every value ended by the moves accepted when this one was, of any field, as past
   * its days where it was. Zero from when the field moved, left out where some may not be counted,
   * as those that code which counted none ended, and where a walk that went whole ended none.
   */
  readonly ended?: number;
  /**
   * Set where some of those values were of this field.
   */
  readonly own?: true;
  /**
   * Set in a restored copy whose own walk ended a value for a move the ledger told whole: once that
   * walk ends, the database tells no more of what the move ended.
   */
  readonly endedAgain?: true;
  /**
   * The instance whose walk first brought a value here, or ended one, until a walk ends: one that
   * another ends, as in a copy taken meanwhile, does not tell what this one ended.
   */
  readonly begun?: string;
  /**
   * When the code first marked the field, set where it was then: what came before is of the fields
   * it may have been renamed from.
   */
  readonly renamed?: string;
}

/**
 * Where a field's values are accepted to be now, and where they were before.
 */
export interface AcceptedField extends AcceptedFieldPlace {
  /**
   * In a copy restored, until a walk brings its values on: by each category it holds some in, those
   * the database it was taken from had them in, which they are judged by. Several, itself included,
   * where a walk had brought on only some.
   */
  readonly brought?: Readonly<Record<string, readonly string[]>>;
  /**
   * Every place before this one, oldest first: a forgetting applied again goes by where the field
   * was when it was asked for. Left out of a field that was never anywhere else.
   */
  readonly before?: readonly AcceptedFieldPlace[];
  /**
   * The other categories its values may still be in, as no walk has reached the end since the field
   * left them, each with the one they count as, where what was accepted since took them: a move is
   * judged against them too. Left out once one has.
   */
  readonly behind?: Readonly<Record<string, string>>;
}

/**
 * The personal data declaration the database accepted, by category, the default one included, and
 * by field marked personal.
 */
export interface AcceptedDeclaration {
  readonly categories: Readonly<Record<string, AcceptedCategory>>;
  /**
   * By an id no rename of its event, command, aggregate or process changes; absent from a
   * declaration put before fields were.
   */
  readonly fields?: Readonly<Record<string, AcceptedField>>;
  /**
   * The privacy laws the database accepted the app under, by name, each with when it first did as
   * an ISO timestamp. One the code no longer declares stays; absent from a declaration put before
   * laws were.
   */
  readonly laws?: Readonly<Record<string, string>>;
  /**
   * The kinds of data each category ever said it holds, by its name: what was sealed in one before
   * its declaration dropped a kind may be of it. Absent from a declaration put before they were.
   */
  readonly kinds?: Readonly<Record<string, readonly string[]>>;
}

/**
 * The declaration the database accepted, which one the code declares since never destroys more
 * than until an operator accepts it.
 */
export interface AcceptedDeclarationStore {
  /**
   * The declaration as it was put, `null` before the first: a field only newer code knows comes
   * back with the rest.
   */
  get(): Promise<AcceptedDeclaration | null>;
  /**
   * Replaces the declaration whole. Called inside the transaction that read the one it replaces,
   * so of two instances writing at once neither undoes the other.
   */
  put(declaration: AcceptedDeclaration): Promise<void>;
}
