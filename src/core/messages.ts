import type { JsonObject, JsonValue } from "./json.ts";

export type Role = "system" | "user" | "assistant" | "tool";

/** A tool invocation the model asked for. `args` is unvalidated at this point. */
export type ToolCall = {
  readonly id: string;
  readonly name: string;
  readonly args: JsonObject;
};

export type SystemMessage = { readonly role: "system"; readonly content: string };
export type UserMessage = { readonly role: "user"; readonly content: string };

export type AssistantMessage = {
  readonly role: "assistant";
  readonly content: string;
  readonly toolCalls?: readonly ToolCall[];
  /**
   * Whatever the provider needs to send this turn back exactly as it came
   * (ADR-0026), such as reasoning blocks. Opaque to Escapement: recorded in the
   * ledger, never counted against the context budget, and dropped if the
   * packer shortens the message, because it would no longer match.
   */
  readonly providerData?: JsonValue;
};

/**
 * The result of a tool call, as the model sees it.
 *
 * Note `isError`: a failed tool call is still an *observation*, not a crash.
 * That is the `correctable` class from ADR-0005 crossing back into the
 * conversation so the model can fix its own mistake.
 */
export type ToolMessage = {
  readonly role: "tool";
  readonly callId: string;
  readonly name: string;
  readonly content: string;
  readonly isError: boolean;
};

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export const system = (content: string): SystemMessage => ({ role: "system", content });
export const user = (content: string): UserMessage => ({ role: "user", content });

export const assistant = (
  content: string,
  toolCalls?: readonly ToolCall[],
  providerData?: JsonValue,
): AssistantMessage => ({
  role: "assistant",
  content,
  ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
  ...(providerData !== undefined ? { providerData } : {}),
});

export const toolResult = (
  call: Pick<ToolCall, "id" | "name">,
  content: string,
  isError = false,
): ToolMessage => ({ role: "tool", callId: call.id, name: call.name, content, isError });

/**
 * The same message with new text. An assistant turn loses its provider data,
 * which would no longer match (ADR-0026); use this whenever a message is
 * rewritten, as the packer does.
 */
export function withContent<M extends Message>(message: M, content: string): M {
  if (message.role !== "assistant") return { ...message, content };
  const { providerData: _dropped, ...rest } = message as AssistantMessage;
  return { ...rest, content } as M;
}

/** Flattens a message to the text that will actually occupy context budget. */
export function messageText(message: Message): string {
  switch (message.role) {
    case "system":
    case "user":
      return message.content;
    case "assistant": {
      const calls = message.toolCalls ?? [];
      if (calls.length === 0) return message.content;
      const rendered = calls.map((c) => `${c.name}(${JSON.stringify(c.args)})`).join("\n");
      return message.content ? `${message.content}\n${rendered}` : rendered;
    }
    case "tool":
      return message.content;
  }
}
