/**
 * Keeps an object's alarm as ever, armed and read, but never fired unless a test calls it: workerd
 * runs one already due as soon as the event loop turns, beside what the test does.
 */
export const holdAlarm = (storage: DurableObjectStorage): void => {
  let at: number | null = null;
  Object.assign(storage, {
    setAlarm: async (time: number | Date) => {
      at = Number(time);
    },
    getAlarm: async () => at,
    deleteAlarm: async () => {
      at = null;
    },
  } satisfies Partial<DurableObjectStorage>);
};
