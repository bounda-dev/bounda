export interface Summary {
  readonly median: number;
  readonly min: number;
  readonly max: number;
  readonly eventsPerSecond: number;
}

export interface SummaryOfFunction {
  (args: { readonly seconds: readonly number[]; readonly events: number }): Summary;
}

export const summaryOf: SummaryOfFunction = ({ seconds, events }) => {
  const sorted = [...seconds].sort((a, b) => a - b);
  const at = (index: number): number => {
    const value = sorted[index];
    if (value === undefined) throw new Error("Nothing was measured");
    return value;
  };
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? at(middle) : (at(middle - 1) + at(middle)) / 2;
  return {
    median,
    min: at(0),
    max: at(sorted.length - 1),
    eventsPerSecond: Math.round(events / median),
  };
};
