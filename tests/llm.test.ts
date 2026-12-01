import { describe, expect, it, vi } from "vitest";
import { makeLlm, parseIntent, type LlmCall } from "../src/llm.js";

describe("parseIntent", () => {
  it("is unknown when the model call throws", async () => {
    const llm: LlmCall = vi.fn(async () => { throw new Error("down"); });
    expect(await parseIntent(llm, "открой сессию Новый скил", ["Новый скил"])).toEqual({ intent: "unknown" });
  });

  it("is unknown when the model returns an intent outside the enum", async () => {
    const llm: LlmCall = vi.fn(async () => ({ intent: "delete_everything" }));
    expect(await parseIntent(llm, "x", [])).toEqual({ intent: "unknown" });
  });

  it("keeps only string fields from a valid answer", async () => {
    const llm: LlmCall = vi.fn(async () => ({ intent: "open", session: "Новый скил", text: "поставь скил X", cwd: 42 }));
    expect(await parseIntent(llm, "открой сессию новый скил и поставь скил X", ["Новый скил"])).toEqual({
      intent: "open", session: "Новый скил", text: "поставь скил X",
    });
  });
});

describe("makeLlm", () => {
  const fakeQuery = (messages: unknown[]) =>
    vi.fn(() => (async function* () { for (const m of messages) yield m; })()) as any;

  it("returns structured_output from the result message and calls Sonnet (owner: no Haiku) without tools or settings", async () => {
    const q = fakeQuery([{ type: "result", subtype: "success", structured_output: { kind: "approve" } }]);
    const llm = makeLlm(q, 1000);
    expect(await llm("sys", "user", { type: "object" })).toEqual({ kind: "approve" });
    const opts = q.mock.calls[0][0].options;
    expect(opts.model).toBe("sonnet");
    expect(opts.settingSources).toEqual([]);
    expect(opts.allowedTools).toEqual([]);
    expect(opts.outputFormat).toEqual({ type: "json_schema", schema: { type: "object" } });
  });

  it("throws when the result is an error on both attempts", async () => {
    const q = fakeQuery([{ type: "result", subtype: "error_during_execution" }]);
    await expect(makeLlm(q, 1000)("s", "u", {})).rejects.toThrow();
    expect(q).toHaveBeenCalledTimes(2);
  });

  it("retries once after a flaky error (seen live: error_max_turns)", async () => {
    let n = 0;
    const q = vi.fn(() => (async function* () {
      n++;
      yield n === 1 ? { type: "result", subtype: "error_max_turns" } : { type: "result", subtype: "success", structured_output: { kind: "approve" } };
    })()) as any;
    expect(await makeLlm(q, 1000)("s", "u", {})).toEqual({ kind: "approve" });
    expect(q).toHaveBeenCalledTimes(2);
  });

  it("does not save its service calls as sessions (they cluttered /resume: one per Telegram message)", async () => {
    const q = vi.fn(() => (async function* () { yield { type: "result", subtype: "success", structured_output: { intent: "status" } }; })());
    await makeLlm(q as any)("s", "u", {});
    expect((q.mock.calls[0] as any)[0].options.persistSession).toBe(false);
  });

  it("passes a requested count and folder for the session list", async () => {
    const llm = vi.fn(async () => ({ intent: "sessions", cwd: "C:\\Users\\owner", limit: 3 }));
    expect(await parseIntent(llm as any, "последние три сессии в C:\\Users\\owner", [])).toEqual({ intent: "sessions", cwd: "C:\\Users\\owner", limit: 3 });
  });

  it("passes a number the owner picked from the last shown list", async () => {
    const llm = vi.fn(async () => ({ intent: "open", pick: 2, text: "посмотри" }));
    expect(await parseIntent(llm as any, "посмотри во второй", [])).toEqual({ intent: "open", pick: 2, text: "посмотри" });
  });

  it("gives the model enough turns for structured output", async () => {
    const q = fakeQuery([{ type: "result", subtype: "success", structured_output: {} }]);
    await makeLlm(q, 1000)("s", "u", {});
    expect(q.mock.calls[0][0].options.maxTurns).toBeGreaterThanOrEqual(4);
  });

  it("throws on timeout", async () => {
    const q = vi.fn(() => (async function* () { await new Promise((r) => setTimeout(r, 200)); yield { type: "result", subtype: "success", structured_output: {} }; })()) as any;
    await expect(makeLlm(q, 20)("s", "u", {})).rejects.toThrow(/timeout/i);
  });
});
