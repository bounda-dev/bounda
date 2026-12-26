/**
 * What a field's move to another category ended: values already past the days of the category it
 * took them from, destroyed rather than moved.
 */
export interface EndedMove {
  /**
   * When the database accepted the move, as `Date.prototype.toISOString` writes it.
   */
  readonly acceptedAt: string;
  /**
   * The category the move took the field from.
   */
  readonly category: string;
  /**
   * What held each value: an event by its id, a scheduled command or the dead letter of one by an
   * id derived from what it was scheduled under.
   */
  readonly records: readonly string[];
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const isEndedMove = (value: unknown): value is EndedMove =>
  isRecord(value) &&
  typeof value.acceptedAt === "string" &&
  Number.isFinite(Date.parse(value.acceptedAt)) &&
  typeof value.category === "string" &&
  value.category !== "" &&
  Array.isArray(value.records) &&
  value.records.every((record) => typeof record === "string" && record !== "");

export interface EndedMovesOfFunction {
  (value: unknown): readonly EndedMove[] | null;
}

/**
 * What moves ended, as a store or a file holds it, `null` for anything else.
 */
export const endedMovesOf: EndedMovesOfFunction = (value) =>
  Array.isArray(value) && value.every(isEndedMove)
    ? value.map(({ acceptedAt, category, records }) => ({
        acceptedAt,
        category,
        records: [...records],
      }))
    : null;
