import type { JsonObject, JsonValue } from "../core/json.ts";
import type { Clock } from "../core/clock.ts";
import type { ToolCall } from "../core/messages.ts";
import { correctable, fatal, toEscapementError, invariant, type EscapementError } from "../core/errors.ts";
import { isJsonValue } from "../core/json.ts";
import { ok, err, type Result } from "../core/result.ts";
import { renderSchema, validateArgs, type InferArgs, type ObjectSchema } from "./schema.ts";

export type ToolContext = {
  readonly runId: string;
  readonly stepId: string;
  readonly clock: Clock;
  readonly signal?: AbortSignal;
};

export type ToolOutcome = Result<JsonValue, EscapementError>;
export type ToolHandler = (args: JsonObject, ctx: ToolContext) => ToolOutcome | Promise<ToolOutcome>;

export type ToolDefinition = {
  readonly name: string;
  readonly description: string;
  readonly schema: ObjectSchema;
  readonly handler: ToolHandler;
  /**
   * No observable side effects.
   *
   * This is not documentation — the orchestrator reads it. Read-only calls in a
   * single assistant turn may be executed concurrently, and a read-only call
   * that fails transiently may be retried without asking the model. Neither is
   * safe for a tool that charges a credit card, so the default is `false`.
   */
  readonly readOnly?: boolean;
  /**
   * A person must approve each call before it runs (ADR-0019). The run
   * suspends at the call and `resume()` carries the decision. Read by the
   * orchestrator, like `readOnly`.
   */
  readonly requiresApproval?: boolean;
  /**
   * Longest one attempt may take, in ms. On expiry the handler's signal is
   * aborted and the attempt fails `transient` with `tool.timeout` (ADR-0024).
   * Measured on the run's clock. Absent means no per-call limit; the run's
   * wall-clock budget still applies.
   */
  readonly timeoutMs?: number;
  /**
   * Longest result, in characters, that goes into the transcript and the
   * ledger. A longer one is cut, with a note saying how much was dropped,
   * and the note counts toward the limit. Applied by `invoke`. Absent means
   * no limit.
   */
  readonly maxResultChars?: number;
};

export type ToolRegistry = {
  get(name: string): ToolDefinition | undefined;
  list(): readonly ToolDefinition[];
  has(name: string): boolean;
  /** Prompt-shaped rendering of the whole toolset. Costs tokens; budgeted for. */
  render(): string;
  /** Resolve, validate, and run a model-issued call. Never throws. */
  invoke(call: ToolCall, ctx: ToolContext): Promise<Result<JsonValue, EscapementError>>;
};

export function createRegistry(tools: readonly ToolDefinition[]): ToolRegistry {
  const byName = new Map<string, ToolDefinition>();
  for (const tool of tools) {
    invariant(/^[a-z][a-z0-9_]*$/.test(tool.name), "tool names must be lower_snake_case", tool.name);
    invariant(!byName.has(tool.name), "duplicate tool name", tool.name);
    byName.set(tool.name, tool);
  }

  const render = (): string =>
    [...byName.values()]
      .map((t) => `- ${t.name}${renderSchema(t.schema)}\n  ${t.description}`)
      .join("\n");

  return {
    get: (name) => byName.get(name),
    has: (name) => byName.has(name),
    list: () => [...byName.values()],
    render,
    invoke: async (call, ctx) => {
      const tool = byName.get(call.name);
      if (!tool) {
        // Correctable, not fatal: the model picked a name that does not exist,
        // and the fix is to tell it which names do (ADR-0005). Listing them is
        // the difference between one corrective turn and a loop.
        return err(
          correctable("tool.unknown", `No tool named "${call.name}". Available tools: ${[...byName.keys()].join(", ")}.`, {
            requested: call.name,
            available: [...byName.keys()],
          }),
        );
      }

      const validated = validateArgs(tool.name, tool.schema, call.args);
      if (!validated.ok) return validated;

      try {
        const outcome = await tool.handler(validated.value, ctx);
        // The result goes into the transcript and the ledger, both JSON. A
        // value that is not JSON (`undefined`, a Date, a class instance) is a
        // handler bug; catch it here, named, instead of downstream.
        if (outcome.ok && !isJsonValue(outcome.value)) {
          return err(
            fatal(
              "tool.invalid_result",
              `Tool "${tool.name}" returned a value that is not JSON (${describe(outcome.value)}).`,
              { tool: tool.name },
            ),
          );
        }
        // The cap lives here, not in the runtime, so a caller of invoke() sees
        // the same result the transcript and the ledger will.
        // Returned rendered, so the runtime does not serialise it again.
        if (outcome.ok && tool.maxResultChars !== undefined) {
          return ok(capResult(renderToolValue(outcome.value), tool.maxResultChars));
        }
        return outcome;
      } catch (thrown) {
        // A handler that throws is a handler with a bug. We classify it as fatal
        // rather than guessing, because a thrown exception carries no evidence
        // that trying again would help.
        return err(toEscapementError(thrown, `tool:${tool.name}`));
      }
    },
  };
}

/** A tool result as the model reads it: strings as they are, anything else as JSON. */
export function renderToolValue(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * Cut `content` to `max` characters, note included, so that a capped result
 * is never capped again when a ledger is re-executed.
 */
export function capResult(content: string, max: number): string {
  if (content.length <= max) return content;
  const note = `\n[truncated: ${content.length} characters, showing the first `;
  const tail = "]";
  const keep = Math.max(0, max - note.length - tail.length - String(max).length);
  if (keep === 0) return content.slice(0, max);
  return `${content.slice(0, keep)}${note}${keep}${tail}`;
}

function describe(value: unknown): string {
  if (value === null || typeof value !== "object") return typeof value;
  return (value as object).constructor?.name ?? "object";
}

/** The optional flags of a `ToolDefinition`, as `tool()` takes them. */
export type ToolOptions = Pick<ToolDefinition, "readOnly" | "requiresApproval" | "timeoutMs" | "maxResultChars">;

/**
 * Convenience for the common case: a handler that cannot fail.
 *
 * `args` is typed from the schema (ADR-0021): write the schema inline, or
 * declare it `as const`, and the handler reads `args.path` as a `string`
 * without a cast. A schema annotated as plain `ObjectSchema` gives
 * `JsonObject`, as it always has.
 */
export function tool<const S extends ObjectSchema>(
  name: string,
  description: string,
  schema: S,
  handler: (args: InferArgs<S>, ctx: ToolContext) => JsonValue | Promise<JsonValue>,
  options: ToolOptions = {},
): ToolDefinition {
  const def: ToolDefinition = {
    name,
    description,
    schema,
    // The registry validated `args` against `schema` before calling us, so this
    // is the one place the cast is sound.
    handler: async (args, ctx) => ok(await handler(args as InferArgs<S>, ctx)),
    // Only the options that were given, so a definition carries no `undefined` keys.
    ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
  };
  return def;
}

/** A tool definition whose handler's `args` are typed from its schema (ADR-0021). */
export type TypedToolDefinition<S extends ObjectSchema> = Omit<ToolDefinition, "schema" | "handler"> & {
  readonly schema: S;
  readonly handler: (args: InferArgs<S>, ctx: ToolContext) => ToolOutcome | Promise<ToolOutcome>;
};

/**
 * Define a tool whose handler returns a full `ToolOutcome`, with `args` typed
 * from the schema. Use it when some failures are `correctable` rather than
 * bugs; use `tool()` when the handler cannot fail.
 */
export function defineTool<const S extends ObjectSchema>(definition: TypedToolDefinition<S>): ToolDefinition {
  const { handler, ...rest } = definition;
  return { ...rest, handler: (args, ctx) => handler(args as InferArgs<S>, ctx) };
}
