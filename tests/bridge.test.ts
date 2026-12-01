import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startBridge, terminalName } from "../src/bridge.js";
import { BotState } from "../src/bot-state.js";
import { Broker } from "../src/broker.js";
import { formatOutgoing, type Outgoing } from "../src/format.js";
import type { LlmCall } from "../src/llm.js";
import { Registry } from "../src/registry.js";

const SECRET = "s3cr3t";
const servers: { close(): void }[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });

async function setup(opts: { botRunning?(name: string): boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "br-"));
  const reg = new Registry(join(dir, "r.json"));
  await reg.load();
  const broker = new Broker(reg);
  const sent: Outgoing[] = [];
  const edits: { id: number; text: string }[] = [];
  const llm: LlmCall = vi.fn(async () => ({ kind: "other" }));
  const state = new BotState(join(dir, "bot-state.json"));
  await state.load();
  const srv = await startBridge(0, SECRET, {
    reg, broker, llm, state,
    // one Telegram message per chunk, like the real sender: 501, 502… (+100 per extra chunk)
    send: async (m) => { sent.push(m); return formatOutgoing(m).map((_c, i) => 500 + sent.length + i * 100); },
    edit: async (id, text) => { edits.push({ id, text }); },
    stopWaitMs: 400,
    botRunning: opts.botRunning,
  });
  servers.push(srv);
  const port = (srv.address() as AddressInfo).port;
  return { reg, broker, sent, edits, port, dir, llm, state };
}

const hookInput = (over: any = {}) => ({
  session_id: "sess-1", transcript_path: "", cwd: "E:\\atlas", permission_mode: "default",
  hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "npm test" }, ...over,
});
const post = (port: number, body: unknown, secret = SECRET, signal?: AbortSignal) =>
  fetch(`http://127.0.0.1:${port}/permission`, { method: "POST", headers: { "content-type": "application/json", "x-bridge-secret": secret }, body: JSON.stringify(body), signal });

describe("bridge", () => {
  it("rejects requests without the shared secret", async () => {
    const { port, sent } = await setup();
    const r = await post(port, hookInput(), "wrong");
    expect(r.status).toBe(403);
    expect(sent).toEqual([]);
  });

  it("asks in Telegram marked as terminal and returns a hook-format allow on 'да'", async () => {
    const { port, sent, broker } = await setup();
    const res = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "permission", origin: "terminal", project: "atlas" });
    expect(sent[0].detail).toContain("npm test");
    broker.answer("atlas", "да");
    const body = await (await res).json();
    expect(body).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  });

  it("stores a masked summary for terminal requests", async () => {
    const { port, sent, reg, broker } = await setup();
    const res = post(port, hookInput({ tool_input: { command: "curl -H 'Authorization: Bearer abcdef123456789' x" } }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // the broker writes the pending record right AFTER the message is sent — wait for it (was flaky under load)
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeDefined());
    expect(reg.get("atlas")!.pending!.summary).not.toContain("abcdef123456789");
    broker.answer("atlas", "нет");
    await res;
  });

  it("'да, и больше не спрашивай' from a terminal passes the CLI's suggestions back as session rules", async () => {
    const { port, sent, broker, llm } = await setup();
    (llm as any).mockResolvedValue({ kind: "approve_always" });
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "localSettings" }];
    const res = post(port, hookInput({ permission_suggestions: suggestions }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    broker.answer("atlas", "да и больше не спрашивай");
    const d = (await (await res).json()).hookSpecificOutput.decision;
    expect(d.behavior).toBe("allow");
    expect(d.updatedPermissions).toEqual([{ ...suggestions[0], destination: "session" }]);
  });

  it("relays a terminal AskUserQuestion and returns the answer as updatedInput", async () => {
    const { port, sent, broker } = await setup();
    const questions = [{ question: "Какой порт?", header: "Порт", options: [{ label: "80", description: "" }, { label: "8080", description: "" }], multiSelect: false }];
    const res = post(port, hookInput({ tool_name: "AskUserQuestion", tool_input: { questions } }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "question", origin: "terminal" });
    expect(sent[0].body).toContain("Какой порт?");
    broker.answer("atlas", "8080, но только локально");
    const d = (await (await res).json()).hookSpecificOutput.decision;
    expect(d).toEqual({ behavior: "allow", updatedInput: { questions, answers: { "Какой порт?": "8080, но только локально" }, response: "8080, но только локально" } });
  });

  it("returns a deny carrying the user's words on anything else", async () => {
    const { port, sent, broker } = await setup();
    const res = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    broker.answer("atlas", "нет, сначала lint");
    const body = await (await res).json();
    expect(body.hookSpecificOutput.decision).toEqual({ behavior: "deny", message: "Пользователь ответил в Telegram: нет, сначала lint" });
  });

  it("a repeated identical request does not send a second Telegram message", async () => {
    const { port, sent, broker } = await setup();
    const a = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const b = post(port, hookInput());
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toHaveLength(1);
    broker.answer("atlas", "да");
    expect((await (await a).json()).hookSpecificOutput.decision.behavior).toBe("allow");
    expect((await (await b).json()).hookSpecificOutput.decision.behavior).toBe("allow");
  });

  it("when the hook goes away (answered in the terminal) the request is withdrawn and marked in Telegram", async () => {
    const { port, sent, edits, broker } = await setup();
    const ac = new AbortController();
    const p = post(port, hookInput(), SECRET, ac.signal).catch(() => undefined);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    ac.abort();
    await p;
    await vi.waitFor(() => expect(edits).toHaveLength(1));
    expect(edits[0].id).toBe(501);
    expect(edits[0].text).toMatch(/npm test[\s\S]*\n\n✔️ решено на ПК$/); // the request stays readable
    expect(broker.hasPending("atlas")).toBe(false);
  });

  it("a NEW request from the same terminal session means the old one was answered at the PC: withdrawn quietly and marked", async () => {
    const { port, sent, edits, broker } = await setup();
    const first = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const second = post(port, hookInput({ tool_input: { command: "npm run build" } }));
    expect((await first).status).toBe(503); // quiet: the orphaned hook passes no decision to the CLI
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(edits.map((e) => e.id)).toEqual([501]);
    expect(edits[0].text).toMatch(/npm test[\s\S]*✔️ решено на ПК$/);
    broker.answer("atlas", "да");
    expect((await (await second).json()).hookSpecificOutput.decision.behavior).toBe("allow");
  });

  it("Stop of a terminal session withdraws its still-pending requests (answered at the PC) and marks them", async () => {
    const { port, sent, edits, broker } = await setup();
    const p = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1" }) });
    expect((await p).status).toBe(503);
    await vi.waitFor(() => expect(edits.map((e) => e.id)).toEqual([501]));
    expect(edits[0].text).toMatch(/npm test[\s\S]*✔️ решено на ПК$/);
    expect(broker.hasPending("atlas")).toBe(false);
  });

  it("after a Telegram answer, the end of the terminal turn sends the result to Telegram — once", async () => {
    const { port, sent, broker, dir } = await setup();
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Вывод: 42" }] } }) + "\n");
    const res = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    broker.answer("atlas", "да");
    await res;
    const stop = () => fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) }).then((r) => r.json());
    expect(await stop()).toEqual({});
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ kind: "done", origin: "terminal", project: "atlas" });
    expect(sent[1].body).toContain("Вывод: 42");
    await stop(); // next turn ended at the PC with no Telegram answer — nothing more
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(2);
  });

  it("the result sent at Stop is from THIS turn: an older turn's text is never reused", async () => {
    const { port, sent, broker, dir } = await setup();
    const transcript = join(dir, "t.jsonl");
    const line = (o: unknown) => JSON.stringify(o) + "\n";
    writeFileSync(transcript,
      line({ type: "assistant", message: { content: [{ type: "text", text: "старый ответ прошлого хода" }] } }) +
      line({ type: "user", message: { role: "user", content: "новый вопрос" } }) +
      line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: {} }] } }) +
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "42" }] } }));
    const res = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    broker.answer("atlas", "да");
    await res;
    await fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].body).not.toContain("старый ответ");
  });

  it("waits for the final answer to reach the transcript (the CLI writes it a moment after Stop fires)", async () => {
    const { port, sent, broker, dir } = await setup();
    const transcript = join(dir, "t.jsonl");
    const line = (o: unknown) => JSON.stringify(o) + "\n";
    writeFileSync(transcript,
      line({ type: "user", message: { role: "user", content: "выполни node" } }) +
      line({ type: "assistant", message: { content: [{ type: "text", text: "1. Запрос: выполнить node" }] } }) +
      line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: {} }] } }) +
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "42" }] } }));
    const res = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    broker.answer("atlas", "да");
    await res;
    await fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) });
    setTimeout(() => appendFileSync(transcript, line({ type: "assistant", message: { content: [{ type: "text", text: "Вывод: 42" }] } })), 100);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].body).toBe("Вывод: 42");
  });

  describe("result at Stop — transcript shapes", () => {
    const line = (o: unknown) => JSON.stringify(o) + "\n";
    const prompt = line({ type: "user", message: { role: "user", content: "выполни node" } });
    const said = (t: string, extra: object = {}) => line({ type: "assistant", message: { content: [{ type: "text", text: t }] }, ...extra });
    const toolUse = line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: {} }] } });
    const toolResult = line({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "42" }] } });
    async function resultFor(transcriptText: string) {
      const { port, sent, broker, dir } = await setup();
      const transcript = join(dir, "t.jsonl");
      writeFileSync(transcript, transcriptText);
      const res = post(port, hookInput());
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      broker.answer("atlas", "да");
      await res;
      await fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) });
      await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 2000 });
      return sent[1].body;
    }

    it("final answer never arrives: says so honestly, never resends the turn's first text as the result", async () => {
      const body = await resultFor(prompt + said("1. Запрос: выполнить node") + toolUse + toolResult);
      expect(body).not.toContain("1. Запрос");
      expect(body).toMatch(/терминал/);
    });

    it("a half-written last line is skipped, the answer before it is used", async () => {
      expect(await resultFor(prompt + toolUse + toolResult + said("Вывод: 42") + '{"type":"assist')).toBe("Вывод: 42");
    });

    it("a subagent's (sidechain) text is not taken for the turn's answer", async () => {
      expect(await resultFor(prompt + toolUse + toolResult + said("Вывод: 42") + said("текст субагента", { isSidechain: true }))).toBe("Вывод: 42");
    });
  });

  it("a Telegram answer, then a queued message continues the turn (block), then the turn ends: one result, at the real end", async () => {
    const { port, sent, broker, dir, reg } = await setup();
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "итог" }] } }) + "\n");
    const res = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    broker.answer("atlas", "да");
    await res;
    await reg.update("atlas", (r) => ({ ...r, queue: ["ещё сделай X"] }));
    const stop = () => fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) }).then((r) => r.json());
    expect((await stop()).decision).toBe("block");
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(1); // the turn goes on — no result yet
    expect(await stop()).toEqual({});
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ kind: "done", body: "итог" });
  });

  it("a long request split into several Telegram messages: only the last one gets the mark, none is erased", async () => {
    const { port, sent, edits } = await setup();
    const long = "вопрос ".repeat(800); // > 4096 characters → two chunks (question text is not truncated)
    const p = post(port, hookInput({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question: long }] } }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1" }) });
    await p;
    await new Promise((r) => setTimeout(r, 50));
    const chunks = formatOutgoing(sent[0]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const e of edits) expect(e.text).not.toBe("✔️ решено на ПК"); // never replaced by the bare mark
    expect(edits.every((e) => e.id === 601 || e.id === 501)).toBe(true);
    expect(edits.filter((e) => e.text.endsWith("✔️ решено на ПК")).map((e) => e.id)).toEqual([601]);
  });

  it("a Telegram message handed to a terminal session at Stop: the result of THAT turn comes back to Telegram", async () => {
    const { port, sent, reg, dir } = await setup();
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "сделал X" }] } }) + "\n");
    await reg.upsert({ name: "atlas", sessionId: "sess-1", cwd: "E:\\atlas", origin: "terminal", status: "working", queue: ["сделай X"], tgMessageIds: [], updatedAt: Date.now() });
    const stop = () => fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) }).then((r) => r.json());
    expect((await stop()).decision).toBe("block"); // the queued Telegram message goes in
    expect(await stop()).toEqual({}); // that turn ends
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "done", origin: "terminal", body: "сделал X" });
  });

  it("seen live 30.11: the bot restarted mid-turn — the result of the Telegram-started turn still comes back", async () => {
    const { port, reg, dir, state } = await setup();
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "сделал X" }] } }) + "\n");
    await reg.upsert({ name: "atlas", sessionId: "sess-1", cwd: "E:\\atlas", origin: "terminal", status: "working", queue: ["сделай X"], tgMessageIds: [], updatedAt: Date.now() });
    const stopAt = (p: number) => fetch(`http://127.0.0.1:${p}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) }).then((r) => r.json());
    expect((await stopAt(port)).decision).toBe("block");
    // a new process: fresh bridge memory, the same files on disk
    const reg2 = new Registry(join(dir, "r.json"));
    await reg2.load();
    const state2 = new BotState(join(dir, "bot-state.json"));
    await state2.load();
    void state;
    const sent2: Outgoing[] = [];
    const srv2 = await startBridge(0, SECRET, { reg: reg2, broker: new Broker(reg2), llm: vi.fn(), state: state2, send: async (m) => { sent2.push(m); return [1]; }, edit: async () => {}, stopWaitMs: 400 });
    servers.push(srv2);
    expect(await stopAt((srv2.address() as AddressInfo).port)).toEqual({});
    await vi.waitFor(() => expect(sent2).toHaveLength(1));
    expect(sent2[0]).toMatchObject({ kind: "done", body: "сделал X" });
  });

  it("a Telegram mark left by a window that closed mid-turn is dropped when the owner types at the PC (no stray «done»)", async () => {
    const { port, sent, reg, dir, state } = await setup();
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "сделал" }] } }) + "\n");
    await reg.upsert({ name: "atlas", sessionId: "sess-1", cwd: "E:\\atlas", origin: "terminal", status: "working", queue: [], tgMessageIds: [], updatedAt: Date.now() });
    await state.markTgTurn("sess-1"); // a Telegram-started turn whose Stop never came
    const hit = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) }).then((r) => r.json());
    await hit("/prompt-check"); // the owner typed in the terminal
    expect(await hit("/stop")).toEqual({});
    await new Promise((r) => setTimeout(r, 600));
    expect(sent).toHaveLength(0);
  });

  it("a terminal turn the owner handled at the PC sends nothing to Telegram at its end", async () => {
    const { port, sent, dir } = await setup();
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "готово" }] } }) + "\n");
    const p = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: "sess-1", transcript_path: transcript }) });
    await p;
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(1);
  });

  it("on daemon shutdown a waiting terminal request is handed back to the CLI (non-200 → quiet hook), not denied", async () => {
    const { port, sent, broker } = await setup();
    const res = post(port, hookInput());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    broker.cancelAll("бот остановлен", "shutdown");
    expect((await res).status).toBe(503);
  });

  it("Stop endpoint hands over one queued message for that terminal session as a block reason", async () => {
    const { port, reg } = await setup();
    await reg.upsert({ name: "atlas", sessionId: "sess-1", cwd: "E:\\atlas", origin: "terminal", status: "idle", queue: ["ещё сделай X", "и Y"], tgMessageIds: [], updatedAt: 1 });
    const stop = (sid: string) => fetch(`http://127.0.0.1:${port}/stop`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: sid }) }).then((r) => r.json());
    expect(await stop("sess-1")).toEqual({ decision: "block", reason: "Пользователь написал в Telegram: ещё сделай X" });
    expect(reg.get("atlas")?.queue).toEqual(["и Y"]);
    expect(await stop("other")).toEqual({});
  });

  describe("a bot-known session that is open in a terminal window (seen live 30.11)", () => {
    const hit = (port: number, path: string, sid: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "x-bridge-secret": SECRET, "content-type": "application/json" }, body: JSON.stringify({ session_id: sid, cwd: "C:\\Users\\owner" }) }).then((r) => r.json());
    const botRec = { name: "Telegram-бот", sessionId: "live-1", cwd: "C:\\Users\\owner", origin: "bot" as const, status: "idle" as const, queue: [], tgMessageIds: [], updatedAt: 1 };

    it.each(["/stop", "/prompt-check", "/session-start"])("a %s hook from the terminal makes the record a terminal one, so Telegram text is queued, never a second copy", async (path) => {
      const { port, reg } = await setup();
      await reg.upsert(botRec);
      await hit(port, path, "live-1");
      expect(reg.get("Telegram-бот")?.origin).toBe("terminal");
    });

    it("its queued Telegram messages are then handed over at Stop", async () => {
      const { port, reg } = await setup();
      await reg.upsert({ ...botRec, queue: ["ответ владельца"] });
      expect(await hit(port, "/stop", "live-1")).toEqual({ decision: "block", reason: "Пользователь написал в Telegram: ответ владельца" });
    });

    it("a session the bot itself is running is left alone", async () => {
      const { port, reg } = await setup({ botRunning: (n) => n === "Telegram-бот" });
      await reg.upsert(botRec);
      await hit(port, "/stop", "live-1");
      expect(reg.get("Telegram-бот")?.origin).toBe("bot");
    });
  });

  it("names a terminal session differently when a bot session already uses the folder name", async () => {
    const { reg } = await setup();
    await reg.upsert({ name: "atlas", cwd: "E:\\atlas", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    expect(terminalName(reg, "E:\\atlas", "s1")).toBe("atlas-терминал");
    expect(terminalName(reg, "E:\\other\\", "s1")).toBe("other");
  });

  const term = (over: any) => ({ name: "app", sessionId: "old", cwd: "E:\\a\\app", origin: "terminal" as const, status: "idle" as const, queue: [], tgMessageIds: [], updatedAt: 1, ...over });

  it("the same terminal session keeps its record", async () => {
    const { reg } = await setup();
    await reg.upsert(term({ sessionId: "s1" }));
    expect(terminalName(reg, "E:\\a\\app", "s1")).toBe("app");
  });

  it("a new terminal session in the same folder takes over a stale record (so its Stop hook gets the queue)", async () => {
    const { port, reg, sent, broker } = await setup();
    await reg.upsert(term({ cwd: "E:\\atlas", name: "atlas", sessionId: "yesterday", queue: ["ещё проверь логи"], updatedAt: Date.now() - 24 * 3600_000 }));
    const res = post(port, hookInput({ session_id: "today" }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(reg.get("atlas")?.sessionId).toBe("today");
    broker.answer("atlas", "нет");
    await res;
  });

  it("a second live terminal in the same folder, or a same-named folder elsewhere, gets its own record", async () => {
    const { reg } = await setup();
    await reg.upsert(term({ sessionId: "busy", pending: { id: "p", kind: "permission", toolName: "Bash", summary: "x", tgMessageIds: [], createdAt: 1, dedupeKey: "k", rounds: 0 } }));
    expect(terminalName(reg, "E:\\a\\app", "abcd1234")).toBe("app-abcd");
    await reg.upsert(term({ sessionId: "s9", pending: undefined }));
    expect(terminalName(reg, "E:\\b\\app", "ef567890")).toBe("app-ef56");
  });
});

describe("stale terminal window guard", () => {
  const call = (port: number, path: string, body: unknown, secret = SECRET) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "x-bridge-secret": secret, "content-type": "application/json" }, body: JSON.stringify(body) });

  it("the bot wrote after this window loaded the session → the prompt is blocked with a /resume hint", async () => {
    const { port, state } = await setup();
    await state.markTerminalLoaded("sid", 100);
    await state.markBotWrote("sid", new Date(2026, 10, 29, 21, 0).getTime());
    const j = await (await call(port, "/prompt-check", { session_id: "sid" })).json();
    expect(j.block).toBe(true);
    expect(j.reason).toContain("продолжали из Telegram");
    expect(j.reason).toContain("21:00");
    expect(j.reason).toContain("/resume");
  });

  it("after the window re-loads the session (/resume → SessionStart) the prompt passes", async () => {
    const { port, state } = await setup();
    await state.markBotWrote("sid", 100);
    expect((await call(port, "/session-start", { session_id: "sid" })).status).toBe(200);
    expect(await (await call(port, "/prompt-check", { session_id: "sid" })).json()).toEqual({ block: false });
  });

  it("a session the bot never touched is not blocked; a bad secret gets 403", async () => {
    const { port } = await setup();
    expect(await (await call(port, "/prompt-check", { session_id: "other" })).json()).toEqual({ block: false });
    expect((await call(port, "/prompt-check", { session_id: "other" }, "wrong")).status).toBe(403);
  });
});

describe("hook script", () => {
  const HOOK = resolve("hooks/permission-request.mjs");
  const run = (env: Record<string, string>, stdin: string) =>
    new Promise<{ code: number | null; out: string; ms: number }>((res) => {
      const t = Date.now();
      const p = spawn(process.execPath, [HOOK], { env: { ...process.env, ...env } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => res({ code, out, ms: Date.now() - t }));
      p.stdin.end(stdin);
    });

  it("exits 0 with empty output quickly when the daemon is down (CLI shows its normal dialog)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hk-"));
    writeFileSync(join(dir, "tg-bridge.secret"), "x");
    const r = await run({ TG_BRIDGE_SECRET_FILE: join(dir, "tg-bridge.secret"), TG_BRIDGE_PORT: "1" }, JSON.stringify(hookInput()));
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect(r.ms).toBeLessThan(3000);
  });

  it("stays out of bot SDK sessions", async () => {
    const r = await run({ TG_BOT_SESSION: "1", TG_BRIDGE_PORT: "1" }, JSON.stringify(hookInput()));
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  });

  it("stop hook relays a queued message and stays quiet when there is none", async () => {
    const { port, reg, dir } = await setup();
    writeFileSync(join(dir, "tg-bridge.secret"), SECRET);
    await reg.upsert({ name: "atlas", sessionId: "sess-1", cwd: "E:\\atlas", origin: "terminal", status: "idle", queue: ["ещё X"], tgMessageIds: [], updatedAt: 1 });
    const STOP = resolve("hooks/stop.mjs");
    const go = () => new Promise<string>((res) => {
      const p = spawn(process.execPath, [STOP], { env: { ...process.env, TG_BRIDGE_SECRET_FILE: join(dir, "tg-bridge.secret"), TG_BRIDGE_PORT: String(port) } });
      let out = "";
      p.stdout.on("data", (x) => (out += x));
      p.on("close", () => res(out));
      p.stdin.end(JSON.stringify({ session_id: "sess-1", hook_event_name: "Stop" }));
    });
    expect(JSON.parse(await go())).toEqual({ decision: "block", reason: "Пользователь написал в Telegram: ещё X" });
    expect(await go()).toBe("");
  });

  const spawnHook = (file: string, env: Record<string, string>, stdin: string) =>
    new Promise<{ code: number | null; out: string; ms: number }>((res) => {
      const t = Date.now();
      const p = spawn(process.execPath, [resolve(file)], { env: { ...process.env, TG_BOT_SESSION: "", ...env } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => res({ code, out, ms: Date.now() - t }));
      p.stdin.end(stdin);
    });

  it("prompt-check prints a block only when the bridge says so; session-start stays silent", async () => {
    const { port, state, dir } = await setup();
    writeFileSync(join(dir, "tg-bridge.secret"), SECRET);
    const env = { TG_BRIDGE_SECRET_FILE: join(dir, "tg-bridge.secret"), TG_BRIDGE_PORT: String(port) };
    const input = JSON.stringify({ session_id: "sid", hook_event_name: "UserPromptSubmit", prompt: "привет" });
    expect((await spawnHook("hooks/prompt-check.mjs", env, input)).out).toBe("");
    await state.markBotWrote("sid", Date.now());
    const blocked = await spawnHook("hooks/prompt-check.mjs", env, input);
    expect(JSON.parse(blocked.out)).toMatchObject({ decision: "block" });
    expect(JSON.parse(blocked.out).reason).toContain("/resume");
    const ss = await spawnHook("hooks/session-start.mjs", env, JSON.stringify({ session_id: "sid", hook_event_name: "SessionStart", source: "resume" }));
    expect(ss).toMatchObject({ code: 0, out: "" });
    expect((await spawnHook("hooks/prompt-check.mjs", env, input)).out).toBe("");
  });

  it("prompt-check lets the prompt through when the bot is down, there is no secret, or in a bot session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hk-"));
    writeFileSync(join(dir, "tg-bridge.secret"), "x");
    const input = JSON.stringify({ session_id: "sid", hook_event_name: "UserPromptSubmit" });
    for (const env of [
      { TG_BRIDGE_SECRET_FILE: join(dir, "tg-bridge.secret"), TG_BRIDGE_PORT: "1" },
      { TG_BRIDGE_SECRET_FILE: join(dir, "missing.secret"), TG_BRIDGE_PORT: "1" },
      { TG_BOT_SESSION: "1", TG_BRIDGE_PORT: "1" },
    ]) {
      const r = await spawnHook("hooks/prompt-check.mjs", env, input);
      expect(r).toMatchObject({ code: 0, out: "" });
      expect(r.ms).toBeLessThan(4000);
    }
  });

  it("relays the daemon's decision to stdout", async () => {
    const { port, sent, broker, dir } = await setup();
    writeFileSync(join(dir, "tg-bridge.secret"), SECRET);
    const pr = run({ TG_BRIDGE_SECRET_FILE: join(dir, "tg-bridge.secret"), TG_BRIDGE_PORT: String(port) }, JSON.stringify(hookInput()));
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });
    broker.answer("atlas", "да");
    const r = await pr;
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).hookSpecificOutput.decision.behavior).toBe("allow");
  });
});
