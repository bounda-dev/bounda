import type { Process } from "./+types/index";

interface StateV1 {
  readonly reminderCount: number;
  readonly nextReminder: string | null;
  readonly customerId: string | null;
}

export const upcasts = [
  ({ reminderCount, ...state }: StateV1) => ({ ...state, reminders: reminderCount }),
] satisfies Process.StateUpcasts;
