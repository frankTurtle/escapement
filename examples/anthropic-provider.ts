/**
 * A `ModelProvider` over the official Anthropic SDK (ADR-0014).
 *
 *   ant auth login            # or set ANTHROPIC_API_KEY
 *   node --experimental-strip-types examples/anthropic-provider.ts
 *
 * The SDK is a devDependency, never a runtime one (ADR-0003): this file shows
 * the adapter you would own in your application. Its one real job is to
 * classify, so that the transition table stays total:
 *
 *   429, 5xx, overloaded, connection errors -> transient (the runtime retries,
 *                                              honouring retry-after)
 *   400, 401, 403, 404, 413                 -> fatal (retrying cannot help)
 *   a refusal                               -> fatal, with the category
 *
 * The SDK's own retries are turned off (`maxRetries: 0`) so that every retry
 * goes through the reducer and lands in the ledger.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Message, ToolCall } from "../src/core/messages.ts";
import { assistant } from "../src/core/messages.ts";
import { fatal, transient, type EscapementError } from "../src/core/errors.ts";
import type { JsonObject } from "../src/core/json.ts";
import { err, ok } from "../src/core/result.ts";
import type { ModelProvider, StopReason } from "../src/providers/provider.ts";
import { canonicalJson } from "../src/core/json.ts";

export type AnthropicProviderOptions = {
  readonly client?: Anthropic;
  readonly model?: string;
  /** Used when the run's budget declares no `maxOutputTokens`. */
  readonly maxTokens?: number;
};

type Blocks = Anthropic.Beta.BetaContentBlock[];

export function anthropicProvider(options: AnthropicProviderOptions = {}): ModelProvider {
  const client = options.client ?? new Anthropic({ maxRetries: 0 });
  const model = options.model ?? "claude-opus-5-5";

  // Escapement's transcript holds text and tool calls, not thinking blocks.
  // The API wants an assistant turn sent back exactly as it came, thinking
  // included, so keep each turn's raw blocks and send those when the same
  // turn comes round again. Keyed by content, so it survives the transcript
  // being copied; a resumed run in a new process falls back to the plain form.
  const raw = new Map<string, Blocks>();
  const keyOf = (content: string, calls: readonly ToolCall[]): string =>
    canonicalJson({ content, calls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args })) });

  return {
    name: `anthropic(${model})`,
    generate: async (request, ctx) => {
      const system = request.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      try {
        const response = await client.beta.messages.create(
          {
            model,
            max_tokens: request.maxOutputTokens ?? options.maxTokens ?? 16_000,
            ...(system.length > 0 ? { system } : {}),
            messages: toApiMessages(request.messages, (m) => raw.get(keyOf(m.content, m.toolCalls ?? []))),
            tools: request.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.schema as unknown as Anthropic.Beta.BetaTool.InputSchema,
            })),
            // On a policy decline the API re-runs the request on a fallback
            // model chosen by refusal category, inside the same call.
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          },
          ctx.signal ? { signal: ctx.signal } : {},
        );

        if (response.stop_reason === "refusal") {
          return err(
            fatal("model.refusal", "The model declined the request.", {
              category: response.stop_details?.category ?? null,
            }),
          );
        }

        const text = response.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("");
        const calls: ToolCall[] = response.content.flatMap((b) =>
          b.type === "tool_use" ? [{ id: b.id, name: b.name, args: b.input as JsonObject }] : [],
        );
        raw.set(keyOf(text, calls), response.content);

        return ok({
          message: assistant(text, calls),
          usage: { promptTokens: response.usage.input_tokens, completionTokens: response.usage.output_tokens },
          stopReason: toStopReason(response.stop_reason, calls.length > 0),
        });
      } catch (thrown) {
        return err(classify(thrown));
      }
    },
  };
}

/** Escapement messages to API messages. Consecutive tool results become one
 *  user turn, as the API expects for a parallel batch. */
function toApiMessages(
  messages: readonly Message[],
  rawFor: (m: Extract<Message, { role: "assistant" }>) => Blocks | undefined,
): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const blocks = rawFor(m);
      out.push({
        role: "assistant",
        content: blocks ?? [
          ...(m.content.length > 0 ? [{ type: "text" as const, text: m.content }] : []),
          ...(m.toolCalls ?? []).map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: c.args })),
        ],
      });
    } else {
      const result: Anthropic.Beta.BetaToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: m.callId,
        content: m.content,
        is_error: m.isError,
      };
      const last = out[out.length - 1];
      if (last?.role === "user" && Array.isArray(last.content)) last.content.push(result);
      else out.push({ role: "user", content: [result] });
    }
  }
  return out;
}

function toStopReason(reason: Anthropic.Beta.BetaStopReason | null, hasCalls: boolean): StopReason {
  switch (reason) {
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    case "stop_sequence":
      return "stop_sequence";
    default:
      return hasCalls ? "tool_use" : "end_turn";
  }
}

/** Who can fix it (ADR-0005), from the SDK's typed errors. */
function classify(thrown: unknown): EscapementError {
  if (thrown instanceof Anthropic.APIConnectionError) {
    return transient("http.connection", thrown.message);
  }
  if (thrown instanceof Anthropic.RateLimitError || thrown instanceof Anthropic.InternalServerError) {
    const retryAfter = Number(thrown.headers?.get("retry-after"));
    return transient(`http.${thrown.status}`, thrown.message, {
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
    });
  }
  if (thrown instanceof Anthropic.APIError) {
    // 529 (overloaded) arrives as a plain APIError; it is worth a retry.
    if (thrown.status === 529) return transient("http.529", thrown.message);
    return fatal(`http.${thrown.status ?? "unknown"}`, thrown.message);
  }
  return fatal("provider.unexpected", thrown instanceof Error ? thrown.message : String(thrown));
}

// Run it: one question, no tools.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { run } = await import("../src/orchestrator/runtime.ts");
  const { outcome, ledger } = await run({
    goal: "In one sentence, what does a clock's escapement do?",
    provider: anthropicProvider(),
    config: { budget: { maxSteps: 2, maxOutputTokens: 2_000 } },
  });
  console.log(outcome);
  console.log(`${ledger.usage.modelCalls} model call(s), ${ledger.usage.totalTokens} tokens`);
}
