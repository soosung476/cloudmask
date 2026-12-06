import { useSyncExternalStore } from "react";

/**
 * Minimal external store for high-frequency values (piano note events, FFT boost readings).
 * Components that subscribe re-render alone, so a note every ~300ms never re-renders the whole
 * kiosk page tree.
 */
export interface ValueBus<T> {
  get(): T;
  set(value: T): void;
  subscribe(listener: () => void): () => void;
}

export function createValueBus<T>(initial: T): ValueBus<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      for (const l of listeners) l();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function useBusValue<T>(bus: ValueBus<T>, serverValue: T): T {
  return useSyncExternalStore(bus.subscribe, bus.get, () => serverValue);
}
