import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { run, type RunWarning } from "../../src/orchestrator/runtime.ts";
import { usageReported } from "../../src/evals/graders.ts";
import type { Grader } from "../../src/evals/types.ts";
import { reexecute } from "../../src/orchestrator/reexecute.ts";
import { Phase } from "../../src/orchestrator/phases.ts";
import {
  replay,
  phasePath,
  toolSequence,
  toolCalls,
  serializeLedger,
  trajectoryFingerprint,
  parseLedger,
} from "../../src/orchestrator/ledger.ts";
import { scriptedProvider, type ScriptedTurn } from "../../src/providers/scripted.ts";
import { capResult, createRegistry, tool } from "../../src/tools/registry.ts";
import type { ObjectSchema } from "../../src/tools/schema.ts";
import type { ModelProvider } from "../../src/providers/provider.ts";
import { manualClock } from "../../src/core/clock.ts";
import { seededRng } from "../../src/core/rng.ts";
import { sequentialIds } from "../../src/core/ids.ts";
import { transient, fatal, Failure } from "../../src/core/errors.ts";
import { err, ok } from "../../src/core/result.ts";

const querySchema: ObjectSchema = {
  type: "object",
  properties: { q: { type: "string" } },
  required: ["q"],
};

const deps = () => ({ clock: manualClock(0), rng: seededRng("test"), ids: sequentialIds() });

const search = tool("search", "Search the index.", querySchema, (args) => `results for ${String(args["q"])}`, {
  readOnly: true,
});

const go = (turns: readonly ScriptedTurn[], extra: Partial<Parameters<typeof run>[0]> = {}) =>
  run({
    goal: "find the answer",
    provider: scriptedProvider(turns),
    tools: createRegistry([search]),
    deps: deps(),
    runId: "run-0001",
    ...extra,
  });

describe("end to end", () => {
  test("a direct answer completes", async () => {
    const { outcome, ledger } = await go([{ say: "the answer is 42" }]);
    assert.deepEqual(outcome, { status: "completed", output: "the answer is 42" });
    assert.deepEqual(phasePath(ledger), [Phase.Assemble, Phase.Model, Phase.Route, Phase.Finalize, Phase.Done]);
    assert.equal(ledger.usage.modelCalls, 1);
  });

  test("a tool call is executed and observed, then the model answers", async () => {
    const { outcome, ledger, state } = await go([
      { say: "let me look", callTools: [{ name: "search", args: { q: "ledgers" } }] },
      { say: "found: ledgers are append-only" },
    ]);
    assert.equal(outcome.status, "completed");
    assert.deepEqual(toolSequence(ledger), ["search"]);
    assert.deepEqual(toolCalls(ledger)[0]?.content, "results for ledgers");
    assert.equal(ledger.usage.toolCalls, 1);
    assert.equal(ledger.usage.modelCalls, 2);
    assert.equal(state.transcript.filter((m) => m.role === "tool").length, 1);
  });

  test("an unknown tool costs one corrective turn, not the run", async () => {
    const { outcome, ledger } = await go([
      { say: "hmm", callTools: [{ name: "serch", args: { q: "x" } }] },
      { say: "let me try that again", callTools: [{ name: "search", args: { q: "x" } }] },
      { say: "done" },
    ]);
    assert.equal(outcome.status, "completed");
    assert.equal(ledger.usage.correctiveTurns, 1);
    assert.deepEqual(
      toolCalls(ledger).map((c) => [c.name, c.ok, c.errorCode]),
      [
        ["serch", false, "tool.unknown"],
        ["search", true, null],
      ],
    );
  });

  test("bad tool arguments are handed back to the model", async () => {
    const { outcome, ledger } = await go([
      { say: "", callTools: [{ name: "search", args: { query: "wrong key" } }] },
      { say: "recovered" },
    ]);
    assert.equal(outcome.status, "completed");
    assert.equal(toolCalls(ledger)[0]?.errorCode, "tool.invalid_arguments");
  });
});

describe("failure handling", () => {
  test("a transient model failure is retried after backoff, invisibly", async () => {
    const { outcome, ledger } = await go([
      { failWith: transient("model.429", "rate limited") },
      { say: "second time lucky" },
    ]);
    assert.equal(outcome.status, "completed");
    assert.equal(ledger.usage.retries, 1);
    assert.ok(phasePath(ledger).includes(Phase.Backoff));
    assert.ok(ledger.finishedAt > 0, "virtual time advanced across the backoff");
  });

  test("backoff is exponential and jittered within the declared band", async () => {
    const waits: number[] = [];
    await run({
      goal: "g",
      provider: scriptedProvider([
        { failWith: transient("model.429", "a") },
        { failWith: transient("model.429", "b") },
        { say: "ok" },
      ]),
      deps: deps(),
      config: { retry: { baseDelayMs: 100, maxDelayMs: 10_000, jitter: 0.25 } },
      onEntry: (entry) => {
        if (entry.event.type === "backoff.elapsed") waits.push(entry.event.waitedMs);
      },
    });
    assert.equal(waits.length, 2);
    assert.ok((waits[0] ?? 0) >= 75 && (waits[0] ?? 0) <= 125, `first wait ${waits[0]} outside 100ms ±25%`);
    assert.ok((waits[1] ?? 0) >= 150 && (waits[1] ?? 0) <= 250, `second wait ${waits[1]} outside 200ms ±25%`);
  });

  test("retries run out and the run fails, rather than looping forever", async () => {
    const { outcome } = await go(
      [
        { failWith: transient("model.429", "x") },
        { failWith: transient("model.429", "x") },
        { failWith: transient("model.429", "x") },
        { failWith: transient("model.429", "x") },
      ],
      { config: { budget: { maxModelAttempts: 2 } } },
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.status === "failed" ? outcome.error.code : "", "model.retries_exhausted");
  });

  test("a provider that throws instead of returning Result is a fault, not a retry", async () => {
    const { outcome } = await run({
      goal: "g",
      provider: {
        name: "broken",
        generate: () => {
          throw new TypeError("undefined is not a function");
        },
      },
      deps: deps(),
    });
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.status === "failed" ? outcome.error.source : "", "provider");
  });

  test("a tool handler that throws ends the run — it is a bug, not an observation", async () => {
    const boom = tool("boom", "explodes", { type: "object", properties: {} }, () => {
      throw new Error("kaboom");
    });
    const { outcome } = await run({
      goal: "g",
      provider: scriptedProvider([{ say: "", callTools: [{ name: "boom", args: {} }] }]),
      tools: createRegistry([boom]),
      deps: deps(),
    });
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.status === "failed" ? outcome.error.class : "", Failure.Fatal);
  });
});

describe("budgets stop runaway runs", () => {
  test("the step budget halts a loop that never answers", async () => {
    const { outcome, ledger } = await go(
      [{ say: "looking", callTools: [{ name: "search", args: { q: "x" } }] }],
      {
        provider: scriptedProvider([{ say: "looking", callTools: [{ name: "search", args: { q: "x" } }] }], {
          onExhausted: "repeat-last",
        }),
        config: { budget: { maxSteps: 4 } },
      },
    );
    assert.equal(outcome.status, "halted");
    assert.equal(outcome.status === "halted" ? outcome.error.code : "", "budget.steps");
    assert.equal(ledger.usage.modelCalls, 4, "exactly the declared number of calls, no more");
  });

  test("wall clock halts a run whose tools are slow", async () => {
    const slow = tool(
      "slow",
      "takes forever",
      { type: "object", properties: {} },
      async (_args, ctx) => {
        await ctx.clock.sleep(60_000);
        return "eventually";
      },
      { readOnly: true },
    );
    const { outcome } = await run({
      goal: "g",
      provider: scriptedProvider([{ say: "", callTools: [{ name: "slow", args: {} }] }], {
        onExhausted: "repeat-last",
      }),
      tools: createRegistry([slow]),
      deps: deps(),
      config: { budget: { maxWallClockMs: 30_000 } },
    });
    assert.equal(outcome.status, "halted");
    assert.equal(outcome.status === "halted" ? outcome.error.code : "", "budget.wall_clock");
  });
});

describe("readOnly governs concurrency and runtime retry", () => {
  test("a transient failure from a readOnly tool is retried without a model turn", async () => {
    let calls = 0;
    const flaky = {
      name: "flaky",
      description: "fails once",
      schema: { type: "object", properties: {} } as ObjectSchema,
      readOnly: true,
      handler: async () => (++calls === 1 ? err(transient("net.reset", "connection reset")) : ok("finally")),
    };
    const { ledger, outcome } = await run({
      goal: "g",
      provider: scriptedProvider([{ say: "", callTools: [{ name: "flaky", args: {} }] }, { say: "done" }]),
      tools: createRegistry([flaky]),
      deps: deps(),
    });
    assert.equal(outcome.status, "completed");
    assert.equal(calls, 2);
    assert.equal(toolCalls(ledger)[0]?.ok, true);
    assert.equal(ledger.usage.modelCalls, 2, "the retry did not cost a model turn");
  });

  test("a write tool is never retried by the runtime", async () => {
    let calls = 0;
    const writer = {
      name: "charge_card",
      description: "takes money",
      schema: { type: "object", properties: {} } as ObjectSchema,
      handler: async () => {
        calls += 1;
        return err(transient("net.reset", "connection reset"));
      },
    };
    await run({
      goal: "g",
      provider: scriptedProvider([{ say: "", callTools: [{ name: "charge_card", args: {} }] }, { say: "gave up" }]),
      tools: createRegistry([writer]),
      deps: deps(),
    });
    assert.equal(calls, 1, "retrying an undeclared tool could double-charge the card");
  });

  test("readOnly calls in one turn run concurrently", async () => {
    const order: string[] = [];
    const mk = (name: string, delay: number) =>
      tool(
        name,
        "d",
        { type: "object", properties: {} },
        async (_a, ctx) => {
          await ctx.clock.sleep(delay);
          order.push(name);
          return name;
        },
        { readOnly: true },
      );
    const { ledger } = await run({
      goal: "g",
      provider: scriptedProvider([
        { say: "", callTools: [{ name: "slow_one", args: {} }, { name: "fast_one", args: {} }] },
        { say: "done" },
      ]),
      tools: createRegistry([mk("slow_one", 100), mk("fast_one", 1)]),
      deps: deps(),
    });
    assert.deepEqual(toolSequence(ledger), ["slow_one", "fast_one"], "results keep the model's order");
    assert.deepEqual(order, ["slow_one", "fast_one"], "both ran; the manual clock makes the race deterministic");
  });
});

describe("the ledger is the artifact", () => {
  test("it replays through the reducer to the identical phase sequence", async () => {
    const { ledger } = await go([
      { say: "looking", callTools: [{ name: "search", args: { q: "a" } }] },
      { failWith: transient("model.429", "slow down") },
      { say: "the answer" },
    ]);
    const result = replay(ledger);
    assert.equal(result.ok, true);
    assert.equal(result.divergence, null);
    assert.equal(result.entriesReplayed, ledger.entries.length);
    assert.equal(result.state.phase, ledger.finalPhase);
  });

  test("provider data is recorded and sent back on the next request (ADR-0026)", async () => {
    const blob = [{ type: "thinking", signature: "s" }];
    const provider = scriptedProvider([
      { say: "looking", callTools: [{ name: "search", args: { q: "a" } }], providerData: blob },
      { say: "the answer" },
    ]);
    const { ledger } = await run({ goal: "g", provider, tools: createRegistry([search]), deps: deps() });
    const sent = provider.requests[1]?.messages.find((m) => m.role === "assistant");
    assert.deepEqual(sent?.role === "assistant" && sent.providerData, blob);
    const recorded = parseLedger(serializeLedger(ledger)).entries.find((e) => e.event.type === "model.succeeded");
    assert.deepEqual(recorded?.event.type === "model.succeeded" && recorded.event.message.providerData, blob);
  });

  test("replay reports exactly where a tampered ledger diverges", async () => {
    const { ledger } = await go([{ say: "answer" }]);
    const entries = ledger.entries.map((e, i) => (i === 2 ? { ...e, to: Phase.Tools } : e));
    const result = replay({ ...ledger, entries });
    assert.equal(result.ok, false);
    assert.equal(result.divergence?.seq, 3);
    assert.equal(result.divergence?.recorded, Phase.Tools);
    assert.equal(result.divergence?.replayed, Phase.Route);
  });

  test("an edit that keeps every phase is still caught, by usage or outcome", async () => {
    const { ledger } = await go([
      { say: "looking", callTools: [{ name: "search", args: { q: "a" } }] },
      { say: "the answer" },
    ]);
    // Rewrite the final answer everywhere it appears in the entries but leave
    // the header alone: phases all match, the outcome does not.
    const entries = ledger.entries.map((e) =>
      e.event.type === "output.finalized" ? { ...e, event: { ...e.event, output: "a different answer" } } : e,
    );
    const edited = replay({ ...ledger, entries });
    assert.equal(edited.ok, false);
    assert.equal(edited.divergence, null);
    assert.deepEqual(edited.mismatches, ["outcome"]);

    const inflated = replay({ ...ledger, usage: { ...ledger.usage, toolCalls: 0 } });
    assert.equal(inflated.ok, false);
    assert.deepEqual(inflated.mismatches, ["usage"]);
    assert.deepEqual(replay(ledger).mismatches, []);
  });

  test("it survives a JSON round trip unchanged", async () => {
    const { ledger } = await go([
      { say: "looking", callTools: [{ name: "search", args: { q: "a" } }] },
      { say: "done" },
    ]);
    const restored = parseLedger(serializeLedger(ledger));
    assert.equal(serializeLedger(restored), serializeLedger(ledger));
    assert.equal(replay(restored).ok, true);
  });

  test("two runs of the same fixture produce byte-identical ledgers", async () => {
    const script: readonly ScriptedTurn[] = [
      { failWith: transient("model.429", "x") },
      { say: "looking", callTools: [{ name: "search", args: { q: "a" } }] },
      { say: "done" },
    ];
    const a = await go(script);
    const b = await go(script);
    assert.equal(serializeLedger(a.ledger), serializeLedger(b.ledger));
    assert.equal(trajectoryFingerprint(a.ledger), trajectoryFingerprint(b.ledger));
  });

  test("a different path produces a different fingerprint", async () => {
    const a = await go([{ say: "direct" }]);
    const b = await go([
      { say: "", callTools: [{ name: "search", args: { q: "a" } }] },
      { say: "indirect" },
    ]);
    assert.notEqual(trajectoryFingerprint(a.ledger), trajectoryFingerprint(b.ledger));
  });

  test("every entry records the transition it caused", async () => {
    const { ledger } = await go([{ say: "answer" }]);
    ledger.entries.forEach((entry, i) => {
      assert.equal(entry.seq, i + 1);
      if (i > 0) assert.equal(entry.from, ledger.entries[i - 1]?.to, "entries form an unbroken chain");
    });
  });
});

describe("cancellation", () => {
  test("an aborted signal ends the run as failed", async () => {
    const controller = new AbortController();
    controller.abort();
    const { outcome } = await run({
      goal: "g",
      provider: scriptedProvider([{ say: "never reached" }]),
      deps: deps(),
      signal: controller.signal,
    });
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.status === "failed" ? outcome.error.code : "", "run.cancelled");
  });
});

describe("fatal classification is respected end to end", () => {
  test("a fatal provider error aborts without retrying", async () => {
    const { outcome, ledger } = await go([{ failWith: fatal("auth.invalid_key", "bad api key") }]);
    assert.equal(outcome.status, "failed");
    assert.equal(ledger.usage.retries, 0);
    assert.ok(!phasePath(ledger).includes(Phase.Backoff));
  });
});

describe("effects are interrupted, not awaited forever (ADR-0024)", () => {
  const hung: ModelProvider = { name: "hung", generate: () => new Promise(() => {}) };

  test("a provider that never answers halts on the wall-clock budget", async () => {
    let seen: AbortSignal | undefined;
    const provider: ModelProvider = {
      name: "hung",
      generate: (_req, ctx) => {
        seen = ctx.signal;
        return new Promise(() => {});
      },
    };
    const started = Date.now();
    const { outcome } = await run({ goal: "g", provider, config: { budget: { maxWallClockMs: 50 } } });
    assert.equal(outcome.status, "halted");
    assert.equal(outcome.status === "halted" ? outcome.error.code : "", "budget.wall_clock");
    assert.ok(Date.now() - started < 2_000, "the run did not wait for the provider");
    assert.equal(seen?.aborted, true, "the provider's signal was aborted");
  });

  test("on a manual clock the deadline fires as virtual time passes", async () => {
    const clock = manualClock(0);
    const provider: ModelProvider = {
      name: "slow",
      generate: async () => {
        await clock.sleep(60_000);
        return new Promise(() => {});
      },
    };
    const { outcome, ledger } = await run({
      goal: "g",
      provider,
      deps: { clock, rng: seededRng("t"), ids: sequentialIds() },
      config: { budget: { maxWallClockMs: 30_000 } },
    });
    assert.equal(outcome.status === "halted" ? outcome.error.code : "", "budget.wall_clock");
    const halt = ledger.entries.find((e) => e.event.type === "budget.exceeded");
    assert.equal(halt?.at, 30_000, "halted at the deadline, not after the sleep");
  });

  test("aborting mid-call cancels at once", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const { outcome } = await run({ goal: "g", provider: hung, signal: controller.signal });
    assert.equal(outcome.status === "failed" ? outcome.error.code : "", "run.cancelled");
    assert.ok(Date.now() - started < 2_000);
  });

  test("aborting during backoff does not sleep the backoff out", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const { outcome } = await run({
      goal: "g",
      provider: scriptedProvider([{ failWith: transient("http.503", "busy") }], { onExhausted: "repeat-last" }),
      signal: controller.signal,
      config: { retry: { baseDelayMs: 10_000, maxDelayMs: 10_000, jitter: 0 } },
    });
    assert.equal(outcome.status === "failed" ? outcome.error.code : "", "run.cancelled");
    assert.ok(Date.now() - started < 2_000, "the 10s backoff was cut short");
  });

  test("a tool over its timeoutMs fails transient and a readOnly one is retried", async () => {
    const clock = manualClock(0);
    let calls = 0;
    const slow = tool(
      "slow",
      "Slow.",
      querySchema,
      async (_args, ctx) => {
        calls += 1;
        if (calls === 1) {
          await clock.sleep(5_000);
          assert.equal(ctx.signal?.aborted, true);
        }
        return "fast enough";
      },
      { readOnly: true, timeoutMs: 1_000 },
    );
    const { ledger } = await run({
      goal: "g",
      provider: scriptedProvider([{ say: "", callTools: [{ name: "slow", args: { q: "x" } }] }, { say: "done" }]),
      tools: createRegistry([slow]),
      deps: { clock, rng: seededRng("t"), ids: sequentialIds() },
    });
    const [record] = toolCalls(ledger);
    assert.equal(record?.ok, true);
    assert.equal(record?.content, "fast enough");
    assert.equal(ledger.usage.retries, 1);
  });

  test("a write tool that times out goes back to the model, not retried", async () => {
    const clock = manualClock(0);
    const stuck = tool("stuck", "Stuck.", querySchema, () => new Promise<string>(() => {}), { timeoutMs: 1_000 });
    const provider = scriptedProvider([{ say: "", callTools: [{ name: "stuck", args: { q: "x" } }] }, { say: "gave up" }]);
    const timed = (async () => {
      const pending = run({ goal: "g", provider, tools: createRegistry([stuck]), deps: { clock, rng: seededRng("t"), ids: sequentialIds() } });
      await new Promise((r) => setTimeout(r, 5));
      clock.advance(1_000);
      return pending;
    })();
    const { outcome, ledger } = await timed;
    assert.equal(outcome.status, "completed");
    assert.equal(toolCalls(ledger)[0]?.errorCode, "tool.timeout");
    assert.equal(ledger.usage.retries, 0);
  });
});

describe("tool retries back off like model retries", () => {
  const flakyThenOk = (failures: number, detail?: { retryAfterMs: number }) => {
    let calls = 0;
    return {
      name: "flaky",
      description: "Flaky.",
      schema: querySchema,
      readOnly: true,
      handler: () => {
        calls += 1;
        return calls <= failures ? err(transient("http.429", "slow down", detail)) : ok("fine");
      },
    };
  };
  const once = (def: ReturnType<typeof flakyThenOk>, budget = {}) =>
    run({
      goal: "g",
      provider: scriptedProvider([{ say: "", callTools: [{ name: "flaky", args: { q: "x" } }] }, { say: "done" }]),
      tools: createRegistry([def]),
      deps: deps(),
      config: { budget: { maxToolAttempts: 4, ...budget }, retry: { baseDelayMs: 100, maxDelayMs: 10_000, jitter: 0 } },
    });

  test("delays grow exponentially", async () => {
    const { ledger } = await once(flakyThenOk(3));
    const [exec] = ledger.entries.flatMap((e) => (e.event.type === "tools.completed" ? e.event.results : []));
    assert.equal(exec?.attempts, 4);
    assert.equal(exec?.durationMs, 100 + 200 + 400);
  });

  test("a retryAfterMs hint longer than the backoff is honoured", async () => {
    const { ledger } = await once(flakyThenOk(1, { retryAfterMs: 2_500 }));
    const [exec] = ledger.entries.flatMap((e) => (e.event.type === "tools.completed" ? e.event.results : []));
    assert.equal(exec?.durationMs, 2_500);
  });
});

describe("maxOutputTokens", () => {
  test("is sent to the provider with every request", async () => {
    const seen: (number | undefined)[] = [];
    const provider: ModelProvider = {
      name: "spy",
      generate: async (req) => {
        seen.push(req.maxOutputTokens);
        return ok({ message: { role: "assistant", content: "done" }, usage: { promptTokens: 1, completionTokens: 1 }, stopReason: "end_turn" });
      },
    };
    await run({ goal: "g", provider, deps: deps(), config: { budget: { maxOutputTokens: 256 } } });
    await run({ goal: "g", provider, deps: deps() });
    assert.deepEqual(seen, [256, undefined]);
  });
});

describe("maxResultChars", () => {
  test("a long result is cut to the limit, note included, and re-executes identically", async () => {
    const big = tool("big", "Big.", querySchema, () => "y".repeat(10_000), { readOnly: true, maxResultChars: 200 });
    const { ledger } = await run({
      goal: "g",
      provider: scriptedProvider([{ say: "", callTools: [{ name: "big", args: { q: "x" } }] }, { say: "done" }]),
      tools: createRegistry([big]),
      deps: deps(),
    });
    const content = toolCalls(ledger)[0]?.content ?? "";
    assert.ok(content.length <= 200, `got ${content.length}`);
    assert.match(content, /\[truncated: 10000 characters, showing the first \d+\]$/);
    const again = await reexecute(ledger, { tools: [big] });
    assert.equal(again.identical, true, `diverged at ${again.firstDifference}`);
  });

  test("invoke() applies the cap, so its callers see what the ledger records", async () => {
    const big = tool("big", "Big.", querySchema, () => ({ rows: "y".repeat(500) }), { maxResultChars: 100 });
    const ctx = { runId: "r", stepId: "tool-0001", clock: manualClock(0), signal: new AbortController().signal };
    const r = await createRegistry([big]).invoke({ id: "c", name: "big", args: { q: "x" } }, ctx);
    assert.ok(r.ok && typeof r.value === "string" && r.value.length <= 100 && r.value.startsWith('{"rows":"yyy'));
  });

  test("capResult leaves short content alone and never exceeds the limit", () => {
    assert.equal(capResult("short", 100), "short");
    for (const max of [1, 10, 45, 46, 60, 1000]) assert.ok(capResult("z".repeat(5000), max).length <= max);
  });
});

describe("a provider that reports zero usage (ADR-0027)", () => {
  const silent = { promptTokens: 0, completionTokens: 0 };

  test("raises one warning per run, at the first such call", async () => {
    const warnings: RunWarning[] = [];
    await go(
      [
        { say: "", callTools: [{ name: "search", args: { q: "a" } }], usage: silent },
        { say: "done", usage: silent },
      ],
      { onWarning: (w) => warnings.push(w) },
    );
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.code, "provider.zero_usage");
    assert.equal(warnings[0]?.stepId, "step-0001");
  });

  test("raises nothing when usage is reported, and usageReported grades the ledger", async () => {
    const warnings: RunWarning[] = [];
    const reported = await go([{ say: "done" }], { onWarning: (w) => warnings.push(w) });
    assert.deepEqual(warnings, []);
    const ok1 = usageReported().grade({ ledger: reported.ledger } as Parameters<Grader["grade"]>[0]);
    assert.ok(!("then" in ok1) && ok1.passed);

    const blind = await go([{ say: "done", usage: silent }]);
    const bad = usageReported().grade({ ledger: blind.ledger } as Parameters<Grader["grade"]>[0]);
    assert.ok(!("then" in bad) && !bad.passed && bad.detail?.["silent"] === 1);
  });
});
