export interface Changes {
  // Whether the change reaches the lines `start` to `end` of the source as it was, counted from
  // 1: one of them or of the two beside them was edited or removed, or lines were added between
  // or beside them.
  readonly reaches: (start: number, end: number) => boolean;
  // The characters the lines new to the source hold beyond those of the lines it lost.
  readonly added: number;
  // The characters the lines the source lost held beyond those of the lines new to it.
  readonly removed: number;
  // Whether the change removed or edited every line from `start` to `end`.
  readonly loses: (start: number, end: number) => boolean;
  // The characters the lines the source lost held.
  readonly lost: number;
}

export interface ChangesBetweenFunction {
  (before: string, after: string): Changes;
}

// Past this many pairs of lines to compare, every line between the first and the last that
// differ counts as changed.
const MOST_PAIRS = 16_000_000;

const lengthOf = (lines: readonly string[]): number =>
  lines.reduce((sum, line) => sum + line.length + 1, 0);

// What changed between two versions of a source, by line, as Stryker's incremental mode needs it
// by character: it tests again the mutants whose code a change reaches and reuses the rest of the
// file's. Stryker's diff may place a line added or removed a few characters into the next one,
// where the two start alike, or at the end of the one before: so a change reaches the lines
// beside it too, a little further than Stryker goes rather than less far.
export const changesBetween: ChangesBetweenFunction = (before, after) => {
  const was = before.split("\n");
  const is = after.split("\n");
  let head = 0;
  while (head < was.length && head < is.length && was[head] === is[head]) head += 1;
  let tail = 0;
  while (
    tail < was.length - head &&
    tail < is.length - head &&
    was[was.length - 1 - tail] === is[is.length - 1 - tail]
  ) {
    tail += 1;
  }
  const old = was.slice(head, was.length - tail);
  const now = is.slice(head, is.length - tail);

  // The longest run of lines both keep, in order: common[i * width + j] is its length from the
  // lines i of `old` and j of `now` on.
  const width = now.length + 1;
  const compared = old.length * now.length <= MOST_PAIRS;
  const common = new Uint16Array(compared ? (old.length + 1) * width : 0);
  const at = (i: number, j: number): number => common[i * width + j] ?? 0;
  if (compared) {
    for (let i = old.length - 1; i >= 0; i -= 1) {
      for (let j = now.length - 1; j >= 0; j -= 1) {
        common[i * width + j] =
          old[i] === now[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
      }
    }
  }

  // Counted up to each line of the source as it was: the lines edited or removed, and the places
  // after a line where lines were added.
  const lost = new Uint32Array(was.length + 2);
  const gaps = new Uint32Array(was.length + 2);
  const lostLines: string[] = [];
  const newLines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < old.length || j < now.length) {
    if (compared && i < old.length && j < now.length && old[i] === now[j]) {
      i += 1;
      j += 1;
    } else if (j >= now.length || (i < old.length && (!compared || at(i + 1, j) >= at(i, j + 1)))) {
      lost[head + i + 1] = 1;
      lostLines.push(old[i] ?? "");
      i += 1;
    } else {
      gaps[head + i] = 1;
      newLines.push(now[j] ?? "");
      j += 1;
    }
  }
  for (let line = 1; line < lost.length; line += 1) {
    lost[line] = (lost[line] ?? 0) + (lost[line - 1] ?? 0);
    gaps[line] = (gaps[line] ?? 0) + (gaps[line - 1] ?? 0);
  }
  const upTo = (counts: Uint32Array, line: number): number =>
    line < 0 ? 0 : (counts[Math.min(line, counts.length - 1)] ?? 0);

  return {
    reaches: (start, end) =>
      upTo(lost, end + 1) - upTo(lost, start - 2) > 0 ||
      upTo(gaps, end) - upTo(gaps, start - 2) > 0,
    loses: (start, end) => upTo(lost, end) - upTo(lost, start - 1) === end - start + 1,
    added: Math.max(0, lengthOf(newLines) - lengthOf(lostLines)),
    removed: Math.max(0, lengthOf(lostLines) - lengthOf(newLines)),
    lost: lengthOf(lostLines),
  };
};
