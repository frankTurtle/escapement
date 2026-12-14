# Decision log

Every architecturally significant choice in Escapement has a numbered ADR.
The process itself is [ADR-0001](adr/0001-record-architecture-decisions.md).

| # | Decision | Status |
| - | -------- | ------ |
| [0001](adr/0001-record-architecture-decisions.md) | Record architecture decisions as ADRs | Accepted |
| [0002](adr/0002-no-langchain-hand-written-orchestrator.md) | Write the orchestrator by hand rather than adopting a framework | Accepted |
| [0003](adr/0003-typescript-esm-zero-runtime-dependencies.md) | TypeScript + ESM, and zero runtime dependencies | Accepted |
| [0004](adr/0004-determinism-substrate-injected-ports.md) | Determinism is a substrate — clock, randomness, and identity are injected | Accepted |
| [0005](adr/0005-error-taxonomy.md) | Classify failures by who can fix them | Accepted |
| [0006](adr/0006-table-driven-fsm-pure-reducer.md) | A frozen transition table, a pure reducer, and effects as data | Accepted |
| [0007](adr/0007-append-only-run-ledger-replay.md) | The ledger is the artifact, and replay is a first-class mode | Accepted |
| [0008](adr/0008-pluggable-tokenizer.md) | A tokenizer port, with a heuristic default that admits it is one | Accepted |
| [0009](adr/0009-in-process-bm25-retriever.md) | Retrieval is a port, with in-process BM25 as the default | Accepted |
| [0010](adr/0010-gitflow-branching-model.md) | GitFlow branching model | Accepted |
| [0011](adr/0011-deterministic-budgeted-context-packing.md) | Context assembly is deterministic budgeted packing | Accepted |
| [0012](adr/0012-eval-regression-gates.md) | Regression gates with a committed baseline and a release-only ratchet | Accepted |
| [0013](adr/0013-trajectory-graders-over-run-ledger.md) | Grade trajectories, with pure functions over the ledger | Accepted · amended by [0017](adr/0017-asynchronous-graders.md) |
| [0014](adr/0014-model-provider-port.md) | The model is a port, and the scripted provider is first-class | Accepted |
| [0015](adr/0015-small-tool-schema-and-readonly.md) | A deliberately small tool schema, and `readOnly` as a machine-readable permission | Accepted |
| [0016](adr/0016-publish-on-tag.md) | Publishing is automated from tags, with guards and no long-lived secret | Accepted |
| [0017](adr/0017-asynchronous-graders.md) | Graders may be asynchronous, so a judge grader can exist outside the gate | Accepted |
| [0018](adr/0018-re-execution-from-the-ledger.md) | Re-execute a run from its ledger, and build eval cases from one | Accepted |
| [0019](adr/0019-suspended-phase-and-resume.md) | A `suspended` phase for approval, resumed from the ledger | Accepted |
| [0020](adr/0020-pipelines-of-runs.md) | Multi-agent pipelines chain runs and link their ledgers | Accepted |
| [0021](adr/0021-schema-typed-tool-handlers.md) | Tool handlers are typed from their schema | Accepted |
| [0022](adr/0022-json-turn-protocol-for-text-models.md) | A JSON turn protocol for models without native tool calls | Accepted |
| [0023](adr/0023-history-packs-whole-turns-newest-first.md) | History packs whole turns, newest first | Accepted |
| [0024](adr/0024-interruptible-effects.md) | Effects are interrupted at the wall-clock budget, on abort, and at a tool's timeout | Accepted |
| [0025](adr/0025-per-call-approval.md) | Approval decisions are per call, and cover only gated calls | Accepted |
| [0026](adr/0026-opaque-provider-data-on-assistant-messages.md) | Assistant messages carry opaque provider data | Accepted |
| [0027](adr/0027-run-warnings.md) | Runs report warnings through a hook, not the ledger | Accepted |

> Gaps in the numbering are ADRs that land with a later feature branch. Numbers
> are allocated when a decision is made, not when it is merged.
