/**
 * Time is an injected port (ADR-0004).
 *
 * Wall-clock time is the second most common source of non-determinism in an
 * agent, after the model itself. A run that consults `Date.now()` directly can
 * never be replayed, and any test that asserts on a duration is a future flake.
 */
export type Clock = {
  /** Milliseconds since epoch. */
  now(): number;
  /** Resolves after roughly `ms`, or as soon as `signal` aborts. Virtual
   *  clocks resolve immediately. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /**
   * Call `fire` once `ms` have passed, unless the returned function is called
   * first. Optional: the runtime uses it to interrupt an effect that outlives
   * the wall-clock budget or a tool's `timeoutMs`, and a clock without it
   * simply cannot interrupt (ADR-0024).
   */
  setTimer?(ms: number, fire: () => void): () => void;
};

/** Longest delay `setTimeout` honours; anything longer fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = (): void => {
        clearTimeout(handle);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const handle = setTimeout(done, Math.min(Math.max(0, ms), MAX_TIMEOUT_MS));
      signal?.addEventListener("abort", done, { once: true });
    }),
  setTimer: (ms, fire) => {
    // A budget of Infinity means "no limit", not "fire immediately".
    if (!(ms <= MAX_TIMEOUT_MS)) return () => {};
    const handle = setTimeout(fire, Math.max(0, ms));
    return () => clearTimeout(handle);
  },
};

export type ManualClock = Clock & {
  /** Move time forward without waiting for it. */
  advance(ms: number): void;
};

/**
 * A clock that only moves when you tell it to — except that `sleep` advances it
 * and resolves immediately. Backoff schedules are therefore testable and
 * instant: a run with 30s of backoff in it takes microseconds and still records
 * the correct elapsed time in its ledger.
 */
export function manualClock(startMs = 0): ManualClock {
  let t = startMs;
  let nextTimer = 0;
  const timers: { at: number; seq: number; fire: () => void }[] = [];

  // Timers fire as time moves past them, in due order, so a timeout raced
  // against a sleep resolves the same way on every run.
  const moveTo = (target: number): void => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const due = timers[0];
      if (due === undefined || due.at > target) break;
      timers.shift();
      t = Math.max(t, due.at);
      due.fire();
    }
    t = Math.max(t, target);
  };

  return {
    now: () => t,
    sleep: async (ms) => {
      moveTo(t + Math.max(0, ms));
    },
    advance: (ms) => {
      moveTo(t + ms);
    },
    setTimer: (ms, fire) => {
      const timer = { at: t + Math.max(0, ms), seq: nextTimer++, fire };
      timers.push(timer);
      return () => {
        const i = timers.indexOf(timer);
        if (i >= 0) timers.splice(i, 1);
      };
    },
  };
}
