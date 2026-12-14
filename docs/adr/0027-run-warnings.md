# ADR-0027: Runs report warnings through a hook, not the ledger

- **Status:** Accepted
- **Date:** 2026-12-14
- **Deciders:** Core maintainers

## Context

A provider adapter that reports `{ promptTokens: 0, completionTokens: 0 }` for
a real call leaves `maxTotalTokens` blind: the run spends tokens the budget never
counts, and nothing says so. Escapement has no logger and should not get one;
it is a library, and printing is the application's choice.

## Decision

- `RunOptions.onWarning?: (warning: RunWarning) => void` is called when the run
  notices something that may make its figures wrong without failing it.
- The first warning is `provider.zero_usage`: a successful model call reported
  no tokens at all. It is raised once per run (a resumed run counts afresh),
  with the step id of the first such call.
- Warnings are not recorded. The ledger already holds each call's usage, so the
  evidence is there for anyone who looks; the grader `usageReported()` looks.
  Recording them would change the ledger format and the byte-for-byte
  comparison for no new information.
- No warning is printed by default.

## Consequences

### What this buys us

A silent adapter is caught live by whoever wires the hook, and after the fact
by an eval, without a logging dependency or a ledger change.

### What this costs us

A run with no hook and no grader still says nothing. A provider that truly has
no usage figures (a local model behind a minimal API) warns on every run; it
should estimate instead, as `scriptedProvider` does.
