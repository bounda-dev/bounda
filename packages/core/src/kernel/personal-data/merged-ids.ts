import { codePointOrder } from "../../adapter/sql/order.ts";

// Every id two stores list, each in code point order, merged into one such order, each once, a
// page at a time: a store's next page is read before its last id is compared, since an id of it
// yet unread may come before the other's.
export async function* mergedIds(
  sources: readonly ((after: string | undefined) => Promise<readonly string[]>)[],
  batchSize: number,
): AsyncGenerator<readonly string[], void, undefined> {
  const cursors = sources.map((read) => ({
    read,
    buffer: [] as string[],
    after: undefined as string | undefined,
    done: false,
  }));
  let page: string[] = [];
  for (;;) {
    for (const cursor of cursors) {
      if (cursor.buffer.length > 0 || cursor.done) continue;
      const read = await cursor.read(cursor.after);
      cursor.buffer = [...read];
      cursor.done = read.length < batchSize;
      cursor.after = read.at(-1) ?? cursor.after;
    }
    const live = cursors.filter(({ buffer }) => buffer.length > 0);
    if (live.length === 0) break;
    const next = live
      .map(({ buffer }) => buffer[0] as string)
      .reduce((least, id) => (codePointOrder(id, least) < 0 ? id : least));
    for (const cursor of live) if (cursor.buffer[0] === next) cursor.buffer.shift();
    page.push(next);
    if (page.length === batchSize) {
      yield page;
      page = [];
    }
  }
  if (page.length > 0) yield page;
}
