# ADR-0026: Assistant messages carry opaque provider data

- **Status:** Accepted
- **Date:** 2026-12-14
- **Deciders:** Core maintainers

## Context

An `AssistantMessage` holds text and tool calls. Some providers need more to
take a turn back: the Anthropic API wants an assistant turn's thinking blocks
returned exactly as they came. The adapter example kept the raw blocks in an
in-memory map keyed by content. That map was lost on a resume in a new process,
it never reached the ledger, and every adapter would have had to build its own.

## Decision

- `AssistantMessage.providerData?: JsonValue` holds whatever the provider needs
  to send the turn back. `assistant(content, toolCalls?, providerData?)` sets it.
- Escapement never reads it. It is recorded in the ledger with the message,
  passed back to the provider in later requests, and costs nothing against the
  context budget (`messageText` ignores it).
- `withContent(message, content)` rewrites a message's text and drops
  `providerData`, because the data would no longer match. The packer uses it
  when it shortens a message; a custom assembler should too.
- `ScriptedTurn.providerData` carries it through `scriptedProvider`,
  `recordingProvider` and `scriptFromLedger`, so re-execution stays byte for
  byte.

## Consequences

### What this buys us

Adapters keep reasoning state without a cache of their own, and it survives
suspend, resume and re-execution because the ledger holds it.

### What this costs us

Ledgers grow by whatever a provider stores there, and the context budget does
not see it. A provider that stores a lot should know that its requests are
larger than the packer's report says. Each `context.assembled` entry records
the window it sent, so a turn's data is stored again at every later assembly:
a ledger grows with the square of a long run's reasoning. Recording windows by
reference is a possible later change.
