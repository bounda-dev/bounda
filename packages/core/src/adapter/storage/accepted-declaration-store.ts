import type { Retention } from "../../contracts/duration.ts";

/**
 * What decides when the data of a category is destroyed, as the database accepted it.
 */
export interface AcceptedCategory {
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
}

/**
 * Where a field's values are accepted to be now, and where they were before.
 */
export interface AcceptedField extends AcceptedFieldPlace {
  /**
   * Every place before this one, oldest first: a forgetting applied again goes by where the field
   * was when it was asked for. Left out of a field that was never anywhere else.
   */
  readonly before?: readonly AcceptedFieldPlace[];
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
