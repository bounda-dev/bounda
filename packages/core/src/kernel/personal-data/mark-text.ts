const MARK_BYTES = 6;

export interface SpelledFunction {
  (text: string): readonly number[];
}

// A text as the numbers a forget ledger's marks hold, some of its bytes in each.
export const spelled: SpelledFunction = (text) => {
  const bytes = [...new TextEncoder().encode(text)];
  return Array.from({ length: Math.ceil(bytes.length / MARK_BYTES) }, (_, nth) =>
    // Past a leading one, so as not to lose a zero.
    bytes
      .slice(nth * MARK_BYTES, (nth + 1) * MARK_BYTES)
      .reduce((value, byte) => value * 256 + byte, 1),
  );
};

export interface SpelledInFunction {
  (marks: readonly number[]): string;
}

// The text `spelled` made `marks` of.
export const spelledIn: SpelledInFunction = (marks) => {
  const bytes = marks.flatMap((mark) => {
    const few: number[] = [];
    for (let left = mark; left > 1; left = Math.floor(left / 256)) few.unshift(left % 256);
    return few;
  });
  return new TextDecoder().decode(new Uint8Array(bytes));
};
