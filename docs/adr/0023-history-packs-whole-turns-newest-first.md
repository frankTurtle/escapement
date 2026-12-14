# ADR-0023: History packs whole turns, newest first

- **Status:** Accepted
- **Date:** 2026-12-14
- **Deciders:** Core maintainers

## Context

[ADR-0011](0011-deterministic-budgeted-context-packing.md) packs history as two
sections, `history.recent` (truncate) and `history.older` (drop), and promises
that the latest turn is the last thing squeezed. Two things broke that promise.

The fill pass walked items oldest to newest. Under `truncate` it cut the first
item that did not fit and stopped, so one large tool result early in the recent
window was kept, shortened, and every newer message after it was dropped,
including the result the model was about to answer. The eval case meant to
guard this only asserted that the section was not starved, which it was not.

Items were single messages. Dropping or truncating one at a time could keep a
tool result whose assistant call was dropped, or the reverse. Every major
provider API rejects a window like that.

## Decision

- `Section.fillFrom: "start" | "end"` picks the end of `items` that is filled
  first. Both history sections use `"end"`. The window still renders in item
  order.
- `ContextItem.group` holds messages that travel with `message` as one unit.
  `conversationItems(prefix, messages)` groups each assistant turn with the
  tool results that answer its calls. A unit is kept or dropped whole;
  truncation only shortens its last message, and only when the rest fits.
- The recent/older split moves whole units, so `recent` can hold a few more
  than `recentMessages` messages rather than separate a result from its call.
- The elision note in `messages` mode is a `user` message, because several
  providers accept system content only at the top of the window.
- A new grader, `latestTurnKept()`, and a new critical eval case,
  `context-keeps-the-newest-result-over-an-older-dump`, check the promise from
  outside the packer. The case fails on 0.3.0.

## Consequences

### What this buys us

The latest turn really is the last thing squeezed, and a packed window is
always one a provider accepts.

### What this costs us

Windows change for any run whose history did not fit. Reports change with
them. `used` in `messages` mode now counts rendered tool calls, which it
previously counted as zero, so it is slightly higher and more accurate.

### What we are explicitly giving up

Splitting a large tool batch across the window. A turn with many large results
is now shortened from its last result only, or dropped whole.

## Alternatives considered

| Option | Why not |
| ------ | ------- |
| Pin `history.recent` | A single enormous tool result would fail the run instead of degrading the window. |
| Repair orphans after packing | Removing an orphan frees space the packer already gave away, and the report would no longer match the window. |
| Truncate every message in a group proportionally | More code for a rare case, and a proportional cut of several results is harder to read than one cut result. |
