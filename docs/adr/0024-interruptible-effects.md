# ADR-0024: Effects are interrupted at the wall-clock budget, on abort, and at a tool's timeout

- **Status:** Accepted
- **Date:** 2026-12-14
- **Deciders:** Core maintainers

## Context

The runtime checked the wall-clock budget only after an effect resolved. A
provider or tool that never answered held the run open forever, and the budget
that exists to bound it never fired. `options.signal` reached providers and
tools, but the runtime's own waits (backoff, tool retry delay) ignored it, so
an aborted run still slept out its backoff. Tools had no per-call time limit.

## Decision

- Every effect runs under `interruptible()` (`src/orchestrator/deadline.ts`).
  It settles with `budget.exceeded` when the remaining wall-clock budget runs
  out, or with `run.cancelled` the moment the caller's signal aborts, and
  aborts the signal it gave the effect in both cases. Providers and tools now
  receive that per-effect signal rather than the caller's.
- `Clock` gains an optional `setTimer(ms, fire)`. `systemClock` uses
  `setTimeout` and treats a delay past `setTimeout`'s limit, `Infinity`
  included, as no timer. `manualClock` fires timers as virtual time passes
  them, in due order, so interruption is as deterministic as everything else.
  A custom clock without `setTimer` keeps the old behaviour.
- `Clock.sleep(ms, signal?)` ends early when the signal aborts. Backoff and
  the tool retry delay pass the effect's signal.
- `ToolDefinition.timeoutMs` (and the `tool()` option) limits one attempt.
  Expiry aborts the handler's signal and fails the attempt `transient` with
  `tool.timeout`, so a `readOnly` tool is retried and any other tool's timeout
  goes back to the model as an error observation (ADR-0015).

## Consequences

### What this buys us

`maxWallClockMs` is a real bound, cancellation is prompt, and a hung tool
costs one timeout instead of the whole run.

### What this costs us

An interrupted effect whose implementation ignores its signal keeps running in
the background and its result is discarded. For a tool with side effects this
means the side effect can happen without a ledger entry. That was already true
of a process crash; the signal is the remedy, and tool authors should honour
it.

A run that hits the wall clock during a backoff now halts from `backoff`
rather than first moving to `model`, so such ledgers are one entry shorter.

### What we are explicitly giving up

Killing work that ignores its signal. JavaScript has no way to do that for a
promise.

## Alternatives considered

| Option | Why not |
| ------ | ------- |
| `Promise.race` against `setTimeout` in the runtime | Real timers break the manual clock: every eval run would race real time. |
| Make `setTimer` required on `Clock` | Breaks every custom clock for a feature most of them can live without. |
| Timeouts only in provider adapters | Each adapter reimplements it, and the budget still is not enforced for tools. |
