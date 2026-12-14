import { systemClock, type Clock } from "../core/clock.ts";
import { seededRng, type Rng } from "../core/rng.ts";
import { sequentialIds, type IdFactory } from "../core/ids.ts";
import { Failure, budgetExceeded, invariant, toEscapementError, transient } from "../core/errors.ts";
import { err } from "../core/result.ts";
import type { Message, ToolCall } from "../core/messages.ts";
import type { ModelProvider } from "../providers/provider.ts";
import { createRegistry, renderToolValue, type ToolRegistry } from "../tools/registry.ts";
import { EventType, Phase, isAtRest } from "./phases.ts";
import type { RunEvent } from "./events.ts";
import type { Effect } from "./effects.ts";
import { effectKinds } from "./effects.ts";
import { reduce } from "./reducer.ts";
import { interruptible } from "./deadline.ts";
import { createRecorder, idCounts, replay, LEDGER_VERSION, type LedgerEntry, type RunLedger } from "./ledger.ts";
import {
  DEFAULT_CONFIG,
  initialState,
  type Budget,
  type Outcome,
  type RetryPolicy,
  type RunConfig,
  type RunState,
  type ToolExecution,
  retryDelayMs,
} from "./state.ts";
import {
  passthroughAssembler,
  trimFinalizer,
  type AssemblyRequest,
  type ContextAssembler,
  type Finalizer,
} from "./assembler.ts";

export type RunDeps = { readonly clock: Clock; readonly rng: Rng; readonly ids: IdFactory };

export type RunOptions = {
  readonly goal: string;
  readonly provider: ModelProvider;
  readonly tools?: ToolRegistry;
  readonly assembler?: ContextAssembler;
  readonly finalizer?: Finalizer;
  readonly config?: {
    readonly budget?: Partial<Budget>;
    readonly retry?: Partial<RetryPolicy>;
    /** Overrides the names taken from `ToolDefinition.requiresApproval`. */
    readonly approvalRequired?: readonly string[];
  };
  readonly deps?: Partial<RunDeps>;
  readonly seed?: string;
  readonly runId?: string;
  /** The run this one follows, as in a pipeline (ADR-0020). Recorded in the
   *  ledger header. */
  readonly parentRunId?: string;
  readonly signal?: AbortSignal;
  /** Called as each transition is recorded. For live tracing; the ledger is
   *  the durable record. */
  readonly onEntry?: (entry: LedgerEntry) => void;
  /** Called when the run sees something worth a look that is not an error
   *  (ADR-0027). Not recorded: the ledger already holds the evidence. */
  readonly onWarning?: (warning: RunWarning) => void;
};

/**
 * Something a run noticed that may make its numbers wrong without failing it.
 *
 * `provider.zero_usage`: a successful model call reported no tokens at all, so
 * the token budget and usage figures cannot see it. Raised once per run, at the
 * first such call (a resumed run counts afresh).
 */
export type RunWarning = {
  readonly code: "provider.zero_usage";
  readonly message: string;
  readonly at: number;
  readonly stepId: string;
};

export type RunResult = {
  readonly outcome: Outcome;
  readonly state: RunState;
  readonly ledger: RunLedger;
};

/**
 * The impure half (ADR-0006).
 *
 * Everything here is plumbing: pull an event, hand it to the reducer, execute
 * whatever effect comes back, turn the result into the next event. It makes no
 * decisions. Every branch that matters — routing, retry, budget — lives in the
 * reducer, which is why a different driver (a replayer, a distributed worker
 * pool, a debugger stepping one event at a time) produces identical behaviour.
 */
export async function run(options: RunOptions): Promise<RunResult> {
  const clock = options.deps?.clock ?? systemClock;
  const seed = options.seed ?? "escapement";
  const rng = options.deps?.rng ?? seededRng(seed);
  const ids = options.deps?.ids ?? sequentialIds();
  const registry = options.tools ?? createRegistry([]);

  const approvalRequired =
    options.config?.approvalRequired ??
    registry
      .list()
      .filter((t) => t.requiresApproval === true)
      .map((t) => t.name)
      .sort();
  const config: RunConfig = {
    budget: { ...DEFAULT_CONFIG.budget, ...options.config?.budget },
    retry: { ...DEFAULT_CONFIG.retry, ...options.config?.retry },
    // Only present when used, so a run without gated tools records the same
    // config, byte for byte, as it always has.
    ...(approvalRequired.length > 0 ? { approvalRequired: [...approvalRequired] } : {}),
  };

  const runId = options.runId ?? ids.next("run");
  const startedAt = clock.now();

  return drive({
    options,
    registry,
    clock,
    rng,
    ids,
    config,
    runId,
    seed,
    goal: options.goal,
    startedAt,
    parentRunId: options.parentRunId,
    state: initialState(runId, options.goal, startedAt),
    history: [],
    first: { type: EventType.RunStarted, at: startedAt, goal: options.goal },
  });
}

/** What a person decided about a suspended run's pending tool calls (ADR-0019). */
export type ResumeDecision = {
  readonly approved: boolean;
  /** Who decided. Required, and recorded in the ledger. */
  readonly by: string;
  readonly note?: string;
  /**
   * Per-call decisions by call id (ADR-0025). A gated call named here takes
   * this value; the rest take `approved`. Calls that never needed approval
   * run regardless.
   */
  readonly calls?: Readonly<Record<string, boolean>>;
};

/**
 * The decision in a `run.resumed` event, or a caller's decision with unset
 * fields dropped. The one place that knows which fields a decision has, so
 * `resume`, `reexecute` and `caseFromLedger` cannot drift apart.
 */
export function decisionOf(source: ResumeDecision): ResumeDecision {
  const { approved, by, note, calls } = source;
  return { approved, by, ...(note !== undefined ? { note } : {}), ...(calls !== undefined ? { calls: { ...calls } } : {}) };
}

export type ResumeOptions = Omit<RunOptions, "goal" | "runId" | "seed" | "config" | "parentRunId"> & {
  readonly decision: ResumeDecision;
};

/**
 * Continue a suspended run from its ledger (ADR-0019).
 *
 * The ledger is the checkpoint: replaying it rebuilds the exact state the run
 * stopped in, and the decision arrives as a `run.resumed` event. Goal, run id,
 * seed and config come from the ledger; the provider, tools and assembler must
 * be the ones the run started with, or what follows is a different run. The
 * returned ledger holds the whole history, so `replay()` covers both halves.
 */
export async function resume(ledger: RunLedger, options: ResumeOptions): Promise<RunResult> {
  const replayed = replay(ledger);
  invariant(replayed.ok, "the ledger does not replay, so it cannot be resumed", {
    divergence: replayed.divergence ? { ...replayed.divergence } : null,
    mismatches: [...replayed.mismatches],
  });
  invariant(replayed.state.phase === Phase.Suspended, "only a suspended run can be resumed", {
    phase: replayed.state.phase,
  });
  invariant(options.decision.by.trim().length > 0, "a resume decision must say who made it");

  const clock = options.deps?.clock ?? systemClock;

  return drive({
    options,
    registry: options.tools ?? createRegistry([]),
    clock,
    rng: options.deps?.rng ?? seededRng(ledger.seed),
    // Numbering carries on from the ledger: a second `step-0001` would collide
    // with the first in anything keyed on step ids, call ids included.
    ids: options.deps?.ids ?? sequentialIds(idCounts(ledger)),
    config: ledger.config,
    runId: ledger.runId,
    seed: ledger.seed,
    goal: ledger.goal,
    startedAt: ledger.startedAt,
    parentRunId: ledger.parentRunId,
    state: replayed.state,
    history: ledger.entries,
    first: { type: EventType.RunResumed, at: clock.now(), ...decisionOf(options.decision) },
  });
}

type Drive = {
  readonly options: Omit<RunOptions, "goal">;
  readonly registry: ToolRegistry;
  readonly clock: Clock;
  readonly rng: Rng;
  readonly ids: IdFactory;
  readonly config: RunConfig;
  readonly runId: string;
  readonly seed: string;
  readonly goal: string;
  readonly startedAt: number;
  readonly parentRunId: string | undefined;
  readonly state: RunState;
  readonly history: readonly LedgerEntry[];
  readonly first: RunEvent;
};

/** The loop `run` and `resume` share: events in, effects out, until the run is at rest. */
async function drive(setup: Drive): Promise<RunResult> {
  const { options, registry, clock, rng, ids, config, runId, seed, startedAt } = setup;
  const assemble = options.assembler ?? passthroughAssembler;
  const finalize = options.finalizer ?? trimFinalizer;
  const recorder = createRecorder(options.onEntry, setup.history);

  let state: RunState = setup.state;
  const events: RunEvent[] = [];
  const effects: Effect[] = [];
  let warnedZeroUsage = false;

  const assemblyRequest = (): AssemblyRequest => ({
    runId,
    step: state.step,
    goal: state.goal,
    transcript: state.transcript,
    tools: registry.list(),
  });

  const apply = (event: RunEvent): void => {
    const from = state.phase;
    const transition = reduce(state, event, config);
    invariant(
      transition.effects.length === 0 || transition.emit.length === 0,
      "a transition may queue effects or emit events, not both — otherwise their order is ambiguous",
      { event: event.type },
    );
    state = transition.state;
    recorder.record({ at: event.at, from, to: state.phase, event, effects: effectKinds(transition.effects) });
    events.push(...transition.emit);
    effects.push(...transition.effects);
  };

  // Applied before the loop: a resumed run starts at rest, in `suspended`.
  apply(setup.first);

  while (!isAtRest(state.phase)) {
    const queued = events.shift();
    if (queued !== undefined) {
      apply(queued);
      continue;
    }

    if (options.signal?.aborted) {
      events.push({ type: EventType.RunCancelled, at: clock.now() });
      continue;
    }

    const effect = effects.shift();
    invariant(effect !== undefined, "the run is stuck: no events queued and no effects pending", {
      phase: state.phase,
    });

    // Wall-clock is the one limit that can be breached *during* an effect, so
    // the runtime watches it here. The reducer still decides what it means.
    const remaining = config.budget.maxWallClockMs - elapsed();
    if (remaining <= 0) {
      events.push(wallClockExceeded());
      continue;
    }

    const event = await interruptible((signal) => execute(effect, signal), {
      clock,
      ms: remaining,
      outer: options.signal,
      // An effect that outlives the budget, or the caller's patience, is cut
      // off rather than awaited: a hung provider must not hold the run open.
      onTimeout: wallClockExceeded,
      onAbort: () => ({ type: EventType.RunCancelled, at: clock.now() }),
    });
    events.push(event);

    // Effects themselves never produce these two; they mean it was cut off.
    const interrupted = event.type === EventType.BudgetExceeded || event.type === EventType.RunCancelled;
    if (!interrupted && elapsed() >= config.budget.maxWallClockMs && !isAtRest(state.phase)) {
      events.push(wallClockExceeded());
    }
  }

  function elapsed(): number {
    return clock.now() - startedAt - state.pausedMs;
  }

  function wallClockExceeded(): RunEvent {
    const ms = elapsed();
    return {
      type: EventType.BudgetExceeded,
      at: clock.now(),
      error: budgetExceeded("budget.wall_clock", `Wall-clock budget exhausted after ${ms}ms.`, {
        elapsedMs: ms,
        limit: config.budget.maxWallClockMs,
      }),
    };
  }

  async function execute(effect: Effect, signal: AbortSignal): Promise<RunEvent> {
    switch (effect.kind) {
      case "assemble": {
        try {
          const context = await assemble(assemblyRequest());
          return { type: EventType.ContextAssembled, at: clock.now(), context };
        } catch (thrown) {
          return { type: EventType.Fault, at: clock.now(), error: toEscapementError(thrown, "assembler") };
        }
      }

      case "call-model": {
        const stepId = ids.next("step");
        try {
          const result = await provideModel(effect.context.messages, stepId, effect.attempt, signal);
          if (result.ok) {
            const { usage } = result.value;
            if (!warnedZeroUsage && usage.promptTokens === 0 && usage.completionTokens === 0) {
              warnedZeroUsage = true;
              options.onWarning?.({
                code: "provider.zero_usage",
                message: `Provider "${options.provider.name}" reported zero tokens for a successful call; token budgets cannot see it.`,
                at: clock.now(),
                stepId,
              });
            }
            return {
              type: EventType.ModelSucceeded,
              at: clock.now(),
              message: result.value.message,
              usage: result.value.usage,
              stopReason: result.value.stopReason,
            };
          }
          return { type: EventType.ModelFailed, at: clock.now(), error: result.error };
        } catch (thrown) {
          // The port says "return a Result". A provider that throws anyway has
          // a bug, and we will not guess that trying again would help.
          return { type: EventType.Fault, at: clock.now(), error: toEscapementError(thrown, "provider") };
        }
      }

      case "execute-tools": {
        const results = await executeTools(effect.calls, signal);
        return { type: EventType.ToolsCompleted, at: clock.now(), results };
      }

      case "wait": {
        // Jitter lives here, not in the reducer: the reducer must stay a pure
        // function of (state, event, config), and the ledger records what was
        // actually waited, so replay never needs the RNG (ADR-0004).
        const waitedMs = jittered(effect.ms);
        await clock.sleep(waitedMs, signal);
        return { type: EventType.BackoffElapsed, at: clock.now(), waitedMs };
      }

      case "finalize": {
        try {
          const output = await finalize(effect.draft, assemblyRequest());
          return { type: EventType.OutputFinalized, at: clock.now(), output };
        } catch (thrown) {
          return { type: EventType.Fault, at: clock.now(), error: toEscapementError(thrown, "finalizer") };
        }
      }
    }
  }

  /** Spread `ms` by the retry policy's jitter. Runtime-side, so the reducer
   *  never needs the RNG (ADR-0004). */
  function jittered(ms: number): number {
    const spread = ms * config.retry.jitter;
    return Math.max(0, Math.round(ms - spread + rng.next() * spread * 2));
  }

  function provideModel(messages: readonly Message[], stepId: string, attempt: number, signal: AbortSignal) {
    const maxOutputTokens = config.budget.maxOutputTokens;
    return options.provider.generate(
      { messages, tools: registry.list(), ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) },
      { runId, stepId, attempt, signal },
    );
  }

  async function executeTools(calls: readonly ToolCall[], signal: AbortSignal): Promise<readonly ToolExecution[]> {
    const allReadOnly = calls.every((c) => registry.get(c.name)?.readOnly === true);
    // Concurrency is a permission the tool granted, not an optimisation we
    // assume (ADR-0015). Anything not declared readOnly runs in order.
    if (allReadOnly && calls.length > 1) return Promise.all(calls.map((call) => runOne(call, signal)));
    const results: ToolExecution[] = [];
    for (const call of calls) results.push(await runOne(call, signal));
    return results;
  }

  async function runOne(call: ToolCall, signal: AbortSignal): Promise<ToolExecution> {
    const stepId = ids.next("tool");
    const startedCall = clock.now();
    const def = registry.get(call.name);
    const readOnly = def?.readOnly === true;
    const maxAttempts = readOnly ? Math.max(1, config.budget.maxToolAttempts) : 1;

    // Each attempt gets the tool's own time limit, if it declared one. A
    // timeout is transient: a readOnly tool is retried, anything else goes
    // back to the model as an error observation.
    const attempt = () =>
      interruptible((attemptSignal) => registry.invoke(call, { runId, stepId, clock, signal: attemptSignal }), {
        clock,
        ms: def?.timeoutMs,
        outer: signal,
        onTimeout: () =>
          err(
            transient("tool.timeout", `Tool "${call.name}" did not finish within ${def?.timeoutMs}ms.`, {
              tool: call.name,
              timeoutMs: def?.timeoutMs ?? null,
            }),
          ),
      });

    let attempts = 0;
    let last = await attempt();
    attempts += 1;

    while (!last.ok && last.error.class === Failure.Transient && attempts < maxAttempts) {
      // The same schedule as a model retry: exponential, jittered, and no
      // sooner than the error's own retryAfterMs.
      await clock.sleep(jittered(retryDelayMs(attempts, config.retry, last.error)), signal);
      if (signal.aborted) break;
      last = await attempt();
      attempts += 1;
    }

    const durationMs = clock.now() - startedCall;
    if (last.ok) {
      return { call, ok: true, content: renderToolValue(last.value), durationMs, attempts };
    }
    return {
      call,
      ok: false,
      content: last.error.message,
      error: last.error,
      durationMs,
      attempts,
    };
  }

  const finishedAt = clock.now();
  const outcome: Outcome = state.outcome ?? {
    status: "failed",
    error: { class: Failure.Fatal, code: "run.no_outcome", message: "run ended without recording an outcome" },
  };

  const ledger: RunLedger = {
    version: LEDGER_VERSION,
    runId,
    goal: setup.goal,
    seed,
    ...(setup.parentRunId !== undefined ? { parentRunId: setup.parentRunId } : {}),
    config,
    startedAt,
    finishedAt,
    finalPhase: state.phase,
    usage: state.usage,
    outcome,
    entries: recorder.entries,
  };

  return { outcome, state, ledger };
}
