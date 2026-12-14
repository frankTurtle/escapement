import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { anthropicProvider } from "../../examples/anthropic-provider.ts";
import { assistant, toolResult, user } from "../../src/core/messages.ts";

/** A client whose `beta.messages.create` answers from a queue and records requests. */
function fakeClient(responses: readonly object[]) {
  const requests: Record<string, unknown>[] = [];
  const queue = [...responses];
  const client = {
    beta: {
      messages: {
        create: async (body: Record<string, unknown>) => {
          requests.push(structuredClone(body));
          return queue.shift();
        },
      },
    },
  } as unknown as Anthropic;
  return { client, requests };
}

const usage = { input_tokens: 10, output_tokens: 5 };
const ctx = { runId: "r", stepId: "step-0001", attempt: 1 };

describe("the Anthropic adapter example", () => {
  test("maps tool use, usage and stop reason, and sends thinking blocks back unchanged", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig" };
    const toolUse = { type: "tool_use", id: "toolu_1", name: "search", input: { q: "x" } };
    const { client, requests } = fakeClient([
      { content: [thinking, toolUse], stop_reason: "tool_use", usage },
      { content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage },
    ]);
    const provider = anthropicProvider({ client });
    const first = await provider.generate({ messages: [user("go")], tools: [] }, ctx);
    assert.ok(first.ok);
    assert.deepEqual(first.value.message.toolCalls, [{ id: "toolu_1", name: "search", args: { q: "x" } }]);
    assert.equal(first.value.stopReason, "tool_use");
    assert.deepEqual(first.value.usage, { promptTokens: 10, completionTokens: 5 });

    const call = { id: "toolu_1", name: "search", args: { q: "x" } };
    await provider.generate(
      { messages: [user("go"), assistant("", [call]), toolResult(call, "hits")], tools: [], maxOutputTokens: 500 },
      ctx,
    );
    const second = requests[1] as { messages: { role: string; content: unknown }[]; max_tokens: number };
    assert.equal(second.max_tokens, 500);
    assert.deepEqual(second.messages[1], { role: "assistant", content: [thinking, toolUse] });
    assert.deepEqual(second.messages[2], {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hits", is_error: false }],
    });
  });

  test("a refusal is fatal with its category, and max_tokens maps through", async () => {
    const { client } = fakeClient([
      { content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" }, usage },
      { content: [{ type: "text", text: "cut" }], stop_reason: "max_tokens", usage },
    ]);
    const provider = anthropicProvider({ client });
    const refused = await provider.generate({ messages: [user("go")], tools: [] }, ctx);
    assert.ok(!refused.ok && refused.error.code === "model.refusal" && refused.error.detail?.["category"] === "cyber");
    const cut = await provider.generate({ messages: [user("go")], tools: [] }, ctx);
    assert.ok(cut.ok && cut.value.stopReason === "max_tokens");
  });
});
