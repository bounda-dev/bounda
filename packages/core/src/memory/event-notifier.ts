import type { EventListener, EventNotifier } from "../adapter/storage/event-notifier.ts";

export interface MemoryEventNotifier extends EventNotifier {
  notify(position: number): void;
}

export interface CreateMemoryEventNotifierFunction {
  (): MemoryEventNotifier;
}

export const createMemoryEventNotifier: CreateMemoryEventNotifierFunction = () => {
  const listeners = new Set<EventListener>();
  return {
    subscribe: async (listener) => {
      listeners.add(listener);
      return async () => {
        listeners.delete(listener);
      };
    },
    // Called once the events are written: a listener that throws fails nothing written, and its
    // error is reported as any uncaught one is.
    notify: (position) => {
      for (const listener of listeners) {
        try {
          listener(position);
        } catch (error) {
          queueMicrotask(() => {
            throw error;
          });
        }
      }
    },
  };
};
