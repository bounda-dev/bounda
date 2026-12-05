interface PayloadV0 {
  readonly total: number;
}

interface Unrelated {
  readonly amount: number;
}

const toCurrent = (payload: PayloadV0) => ({
  customerId: "",
  lines: [{ sku: "x", quantity: 1, unitPrice: payload.total }],
});

const wantsUnrelated = (payload: Unrelated) => ({
  customerId: "",
  lines: [{ sku: "x", quantity: 1, unitPrice: payload.amount }],
});

export const upcasts = [toCurrent, wantsUnrelated] as const;

export const plainUpcasts = [toCurrent, wantsUnrelated];
