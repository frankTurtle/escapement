# ADR-0025: Approval decisions are per call, and cover only gated calls

- **Status:** Accepted
- **Date:** 2026-12-14
- **Deciders:** Core maintainers

## Context

[ADR-0019](0019-suspended-phase-and-resume.md) suspends a run when any call in
a batch needs approval, and `resume()` takes one decision for the whole batch.
Two things follow that nobody asked for. A decline also declined the ungated
calls next to the gated one, so a harmless `read` was refused because it shared
a turn with a `commit`. And a batch of two gated calls could not have one
approved and the other declined.

## Decision

- The decision applies to gated calls only. A call whose tool does not
  require approval runs on resume whatever the decision.
- `ResumeDecision.calls` (and `run.resumed`'s `calls`) maps call ids to a
  decision, overriding `approved` for the calls it names.
- If any call may run, the run goes to `tools` with just those calls. The
  declined calls' observations wait in `RunState.held` and join the results at
  `tools.completed`, sorted into the order the model made the calls. If none
  may run, the run goes to `observe` as before.
- `reexecute` and `caseFromLedger` carry `calls` through.

## Consequences

### What this buys us

A reviewer can approve exactly what they mean to, and refusing one call no
longer silently refuses its neighbours.

### What this costs us

`RunState` gains `held`. A 0.3.0 ledger in which a decline covered an ungated
call next to a gated one no longer replays: the reducer now runs the ungated
call. We judged that case rare and the old behaviour a bug.

### What we are explicitly giving up

Running the ungated calls before suspending. They still wait for the decision,
which keeps the batch one effect and the ledger simple.

## Alternatives considered

| Option | Why not |
| ------ | ------- |
| Run ungated calls first, then suspend | Splits one batch into two effects and two observations, and the model sees half a turn's results while the other half waits. |
| Keep all-or-nothing and document it | Leaves the neighbouring-call refusal in place, which no caller wants. |
| A list of approved ids instead of a map | Cannot express "approve all except this one" without restating every id. |
