import type { Process } from "./+types/index";

interface StateV1 {
  readonly reminderCount: number;
  readonly reminder: string | null;
  readonly customerId: string | null;
}

export const upcasts = [
  ({ reminderCount, reminder, ...state }: StateV1) => ({
    ...state,
    reminders: reminderCount,
    nextReminder: reminder,
  }),
] satisfies Process.StateUpcasts;

export const deadlines = { reminder: "nextReminder" } satisfies Process.RenamedDeadlines;
