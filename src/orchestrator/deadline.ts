import type { Clock } from "../core/clock.ts";

export type Interruptible<T> = {
  readonly clock: Clock;
  /** Give up after this long. `undefined`, or a clock without `setTimer`,
   *  means never. */
  readonly ms: number | undefined;
  /** The value to settle with when time runs out. */
  readonly onTimeout: () => T;
  /** The caller's signal. Aborting it settles with `onAbort` at once. */
  readonly outer?: AbortSignal;
  readonly onAbort?: () => T;
};

/**
 * Run `work`, but settle early if time runs out or the caller aborts
 * (ADR-0024).
 *
 * `work` gets a signal that is aborted in either case, so a well-behaved
 * provider or tool stops too. One that ignores the signal keeps running in the
 * background, and its result is discarded: the run has already moved on.
 */
export function interruptible<T>(work: (signal: AbortSignal) => Promise<T>, options: Interruptible<T>): Promise<T> {
  const { clock, ms, onTimeout, outer, onAbort } = options;
  // Nothing can interrupt this call: skip the controller and listeners.
  if ((ms === undefined || !clock.setTimer) && !onAbort) return work(outer ?? new AbortController().signal);
  const controller = new AbortController();
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let cancelTimer: () => void = () => {};
    const stopListening = (): void => outer?.removeEventListener("abort", aborted);
    /** Settle once: clean up, then run `then`. Later calls do nothing. */
    const finish = (then: () => void): void => {
      if (settled) return;
      settled = true;
      cancelTimer();
      stopListening();
      then();
    };
    const settle = (value: T): void => finish(() => resolve(value));
    function aborted(): void {
      if (onAbort) settle(onAbort());
    }

    if (outer?.aborted && onAbort) return settle(onAbort());
    outer?.addEventListener("abort", aborted, { once: true });
    if (ms !== undefined && clock.setTimer) {
      cancelTimer = clock.setTimer(ms, () => {
        if (settled) return;
        const value = onTimeout();
        controller.abort();
        settle(value);
      });
    }

    work(signal).then(settle, (thrown: unknown) => finish(() => reject(thrown)));
  });
}
