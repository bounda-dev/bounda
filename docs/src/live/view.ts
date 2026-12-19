export type ActionName = "place" | "pay" | "cancel" | "wait" | "rebuild" | "forget";

export interface LiveField {
  readonly name: string;
  readonly text: string;
  readonly sealed: boolean;
  // Sealed under a key that was destroyed.
  readonly lost: boolean;
}

export interface LiveEvent {
  readonly position: number;
  readonly stream: string;
  readonly type: string;
  // Written by the runtime itself, not decided by a command.
  readonly runtime: boolean;
  readonly fields: readonly LiveField[];
}

export interface LiveRow {
  readonly orderId: string;
  readonly customerId: string;
  readonly status: string;
  readonly total: number;
  readonly note: string | null;
}

export interface LiveView {
  readonly now: string;
  // The events the read model has yet to project.
  readonly behind: number;
  readonly events: readonly LiveEvent[];
  readonly rows: readonly LiveRow[];
}

export interface Outcome {
  readonly call: string;
  readonly answer: string;
  readonly refused: boolean;
  // The module that decided, by its path in the app.
  readonly file: string;
}

export interface Scene {
  readonly opening: readonly ActionName[];
  readonly actions: readonly ActionName[];
}

export const SCENES = {
  shop: {
    opening: ["place", "pay", "place"],
    actions: ["place", "pay", "cancel", "wait", "rebuild", "forget"],
  },
  reactions: { opening: ["place"], actions: ["wait", "pay", "place"] },
  rebuild: { opening: ["place", "pay", "place"], actions: ["rebuild", "place", "pay"] },
  forget: { opening: ["place", "place"], actions: ["forget", "rebuild", "place"] },
} as const satisfies Readonly<Record<string, Scene>>;

export type SceneName = keyof typeof SCENES;

export const ACTION_LABELS: Readonly<Record<ActionName, string>> = {
  place: "Place an order",
  pay: "Pay it",
  cancel: "Cancel it",
  wait: "Let two days pass",
  rebuild: "Rebuild the read model",
  forget: "Forget Ada",
};

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", '"': "&quot;" };
const escapeHtml = (text: string): string => text.replace(/[&<"]/g, (c) => ESCAPES[c] ?? c);

// `4212` as the ledger writes a position: `004 212`.
export const positionText = (position: number): string =>
  String(position)
    .padStart(6, "0")
    .replace(/(\d{3})(\d{3})$/, "$1 $2");

const fieldHtml = ({ name, text, sealed, lost }: LiveField): string => {
  const value = sealed
    ? `<span class="sealed${lost ? " lost" : ""}" title="${
        lost ? "Sealed under a key that no longer exists" : "Sealed under the customer's key"
      }">${escapeHtml(text.slice(0, 8))}…</span>`
    : `<span class="value">${escapeHtml(text)}</span>`;
  return `<span class="field"><span class="name">${escapeHtml(name)}</span> ${value}</span>`;
};

const eventHtml = (event: LiveEvent): string =>
  `<tr data-position="${event.position}"${event.runtime ? ' class="runtime"' : ""}>` +
  `<td class="position">${positionText(event.position)}</td>` +
  `<td class="stream">${escapeHtml(event.stream)}</td>` +
  `<td class="type">${escapeHtml(event.type)}</td>` +
  `<td class="payload">${event.fields.map(fieldHtml).join(" ")}</td></tr>`;

const rowHtml = (row: LiveRow): string =>
  `<tr data-order="${escapeHtml(row.orderId)}" data-row="${escapeHtml(JSON.stringify(row))}">` +
  `<td>${escapeHtml(row.orderId)}</td><td>${escapeHtml(row.customerId)}</td>` +
  `<td class="status">${escapeHtml(row.status)}</td><td class="amount">${row.total}</td>` +
  `<td>${row.note === null ? '<span class="null">null</span>' : escapeHtml(row.note)}</td></tr>`;

export const eventsHtml = (events: readonly LiveEvent[]): string => events.map(eventHtml).join("");

export const rowsHtml = (view: LiveView): string => view.rows.map(rowHtml).join("");

const CLOCK = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});

export const clockText = (view: LiveView): string => CLOCK.format(new Date(view.now));

export const lagText = ({ behind }: LiveView): string =>
  behind > 0 ? `${behind} ${behind === 1 ? "event" : "events"} behind` : "caught up";
