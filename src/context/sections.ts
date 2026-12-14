import { messageText, type Message, type Role } from "../core/messages.ts";

export type ContextItem = {
  readonly id: string;
  readonly message: Message;
  /** Relevance, where the section's source computed one. Used for ordering. */
  readonly score?: number;
  /**
   * Messages that travel with `message` as one unit: an assistant turn's tool
   * results, which a provider rejects without the call that produced them.
   * The unit is kept or dropped whole; truncation only shortens its last
   * message, and only when everything before it fits.
   */
  readonly group?: readonly Message[];
};

/** Every message an item renders, `message` first. */
export const itemMessages = (item: ContextItem): readonly Message[] => [item.message, ...(item.group ?? [])];

export const Overflow = {
  /** Skip the item and try the next one. Smaller items may still fit. */
  Drop: "drop",
  /** Cut the item down to the space left, then stop. */
  Truncate: "truncate",
} as const;

export type OverflowPolicy = (typeof Overflow)[keyof typeof Overflow];

export type SectionRender =
  | { readonly mode: "messages" }
  | { readonly mode: "block"; readonly role: Role; readonly header?: string; readonly separator?: string };

export type Section = {
  readonly id: string;
  /**
   * Allocation precedence under contention. Lower wins. This is *not* where the
   * section appears in the window — that is `order`. Conflating the two is why
   * naive assemblers drop the wrong thing: the most important content
   * (the latest turn) is usually rendered last.
   */
  readonly priority: number;
  /** Position in the rendered window. Defaults to `priority`. */
  readonly order?: number;
  /**
   * Required and complete. Pinned sections are allocated first and are never
   * truncated or partially included. If the pinned set does not fit, assembly
   * fails rather than silently shortening something you declared essential.
   */
  readonly pinned?: boolean;
  /** Fair-share cap on the discretionary pool, 0..1. Applied only while
   *  sections are competing; leftover space ignores it. */
  readonly maxShare?: number;
  /** Below this allocation the section contributes nothing. Half a retrieved
   *  document is worse than none. */
  readonly minTokens?: number;
  readonly overflow?: OverflowPolicy;
  readonly items: readonly ContextItem[];
  readonly render?: SectionRender;
  /** Rendered into the window when items were left out. */
  readonly elisionNote?: (dropped: number) => string;
  /**
   * Which end of `items` is filled first when they do not all fit. `"end"`
   * keeps the last items, the right choice for history, where the newest
   * turn matters most; the window still renders in item order. Default
   * `"start"`.
   */
  readonly fillFrom?: "start" | "end";
};

/** Messages as one block of text, one per line, as a `block` section renders them. */
export const messagesText = (messages: readonly Message[]): string => messages.map(messageText).join("\n");

export const itemText = (item: ContextItem): string => messagesText(itemMessages(item));

export function textItem(id: string, role: "system" | "user" | "assistant", content: string, score?: number): ContextItem {
  const message = { role, content } as Message;
  return score === undefined ? { id, message } : { id, message, score };
}

export function messageItem(id: string, message: Message, score?: number): ContextItem {
  return score === undefined ? { id, message } : { id, message, score };
}

/**
 * Split a conversation into items, keeping each assistant turn together with
 * the tool results that answer its calls, so packing can never leave a result
 * without its call (or a call without its results).
 */
export function conversationItems(prefix: string, messages: readonly Message[]): ContextItem[] {
  const items: ContextItem[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i] as Message;
    const calls = message.role === "assistant" ? (message.toolCalls ?? []) : [];
    const callIds = new Set(calls.map((c) => c.id));
    const group: Message[] = [];
    while (calls.length > 0) {
      const next = messages[i + 1];
      if (next?.role !== "tool" || !callIds.has(next.callId)) break;
      group.push(next);
      i += 1;
    }
    const id = `${prefix}:${items.length}`;
    items.push(group.length > 0 ? { id, message, group } : { id, message });
  }
  return items;
}
