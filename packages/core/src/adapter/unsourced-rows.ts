export interface UnsourcedMarkFunction {
  (readModel: string): string;
}

/**
 * The checkpoint that says a read model's table holds rows from before its personal fields said
 * whom else a value was copied from: no forgetting of that other person reaches the copy, so the
 * runtime serves nothing of the table and rebuilds it. An adapter's `createReadModel` sets it to 1
 * in the transaction that adds a `<field>__from` to a table that already had the `<field>__key`.
 * What fills the table anew removes it.
 */
export const unsourcedMark: UnsourcedMarkFunction = (readModel) =>
  `read-model:unsourced:${readModel}`;
