/**
 * Hook-free polling helpers for the cycle history view: a tick is skipped
 * while a request is in flight, and responses that are no longer the latest
 * request (or arrive after abort) are ignored.
 */
import type { CycleState } from "./cycle-state";

export function shouldPoll(state: CycleState, inFlight: boolean): boolean {
  return state === "running" && !inFlight;
}

export interface RequestGuard {
  inFlight(): boolean;
  /** Start a request: aborts nothing, returns its sequence number and abort signal. */
  begin(): { seq: number; signal: AbortSignal };
  /** True when `seq` is the latest request and nothing was aborted since. */
  isCurrent(seq: number): boolean;
  /** Mark `seq` finished (frees the in-flight slot if it is the latest). */
  finish(seq: number): void;
  /** Abort the in-flight request and invalidate all earlier ones. */
  abort(): void;
}

export function createRequestGuard(): RequestGuard {
  let latest = 0;
  let active = false;
  let controller: AbortController | null = null;
  return {
    inFlight: () => active,
    begin() {
      latest += 1;
      controller = new AbortController();
      active = true;
      return { seq: latest, signal: controller.signal };
    },
    isCurrent: (seq) => seq === latest && !(controller?.signal.aborted ?? false),
    finish(seq) {
      if (seq === latest) active = false;
    },
    abort() {
      latest += 1;
      controller?.abort();
      active = false;
    },
  };
}
