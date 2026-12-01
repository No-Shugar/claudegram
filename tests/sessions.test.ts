import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Broker } from "../src/broker.js";
import type { Outgoing } from "../src/format.js";
import type { LlmCall } from "../src/llm.js";
import { Registry } from "../src/registry.js";
import { SessionManager, TooManySessions } from "../src/sessions.js";
import { BotState } from "../src/bot-state.js";

type Script = (opts: any, inputs: AsyncIterator<any>) => AsyncGenerator<any>;

function fakeSdk(script: Script) {
  const calls: any[] = [];
  const query = vi.fn(({ prompt, options }: any) => {
    calls.push(options);
    const g = script(options, prompt[Symbol.asyncIterator]());
    return Object.assign(g, { interrupt: vi.fn(async () => undefined), close: vi.fn() });
  });
  return { query: query as any, calls, renameSession: vi.fn(async () => undefined) };
}

async function setup(script: Script, max = 3, permissionMode?: "default" | "acceptEdits") {
  const reg = new Registry(join(mkdtempSync(join(tmpdir(), "ses-")), "r.json"));
  await reg.load();
  const broker = new Broker(reg);
  const sent: Outgoing[] = [];
  let nextId = 100;
  const ev = { send: vi.fn(async (m: Outgoing) => { sent.push(m); return [nextId++]; }), status: vi.fn() };
  const llm: LlmCall = vi.fn(async () => ({ kind: "other" }));
  const sdk = fakeSdk(script);
  const mgr = new SessionManager({ query: sdk.query, renameSession: sdk.renameSession, reg, broker, llm, ev, max, permissionMode });
  return { reg, broker, sent, ev, sdk, mgr };
}

const text = (t: string) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const init = (id = "s1") => ({ type: "system", subtype: "init", session_id: id });
const done = (t = "готово") => ({ type: "result", subtype: "success", result: t });
const toolOpts = (id = "t1") => ({ signal: new AbortController().signal, toolUseID: id, requestId: "r-" + id });

describe("SessionManager", () => {
  it("refuses a 4th concurrent session and does not start it", async () => {
    const forever: Script = async function* (_o, inputs) { await inputs.next(); yield init(); await new Promise(() => {}); };
    const { mgr, sdk } = await setup(forever, 3);
    for (const n of ["a", "b", "c"]) await mgr.start(n, "E:\\" + n, "go");
    await expect(mgr.start("d", "E:\\d", "go")).rejects.toBeInstanceOf(TooManySessions);
    expect(sdk.query).toHaveBeenCalledTimes(3);
  });

  it("asks permission in Telegram with project and command, and allows on 'да'", async () => {
    let decision: any;
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      yield text("Часть: rate-limiter. Запускаю тесты, чтобы проверить фикс.");
      decision = await opts.canUseTool("Bash", { command: "npm test" }, toolOpts());
      yield done();
    };
    const { mgr, broker, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "почини лимиты");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "permission")).toBe(true));
    const p = sent.find((m) => m.kind === "permission")!;
    expect(p.project).toBe("atlas");
    expect(p.detail).toContain("npm test");
    expect(p.body).toContain("rate-limiter");
    broker.answer("atlas", "да");
    await vi.waitFor(() => expect(decision).toEqual({ behavior: "allow", updatedInput: { command: "npm test" } }));
  });

  it("stores a masked summary of the pending request (it is shown later by /status and restart notices)", async () => {
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      await opts.canUseTool("Bash", { command: "export API_TOKEN=sk-live-abcdef123456789 && deploy" }, toolOpts());
      yield done();
    };
    const { mgr, reg } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeDefined());
    expect(reg.get("atlas")!.pending!.summary).not.toContain("sk-live-abcdef123456789");
  });

  it("'стоп' during a pending permission clears it, so the next message is not swallowed", async () => {
    let decision: any;
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      decision = await opts.canUseTool("Bash", { command: "git push --force" }, toolOpts());
      await new Promise(() => {});
    };
    const { mgr, broker, reg, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "permission")).toBe(true));
    await mgr.interrupt("atlas");
    expect(broker.hasPending("atlas")).toBe(false);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeUndefined());
    await vi.waitFor(() => expect(decision?.behavior).toBe("deny"));
  });

  it("'стоп' is not reported as an error: no ⚠️ message, status 'interrupted'", async () => {
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      yield text("Запрос: выполнить node");
      await opts.canUseTool("Bash", { command: "node -e 1" }, toolOpts());
      yield { type: "result", subtype: "error_during_execution" }; // what the SDK yields after interrupt()
    };
    const { mgr, reg, sent, ev } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "permission")).toBe(true));
    await mgr.interrupt("atlas");
    await vi.waitFor(() => expect(reg.get("atlas")?.status).toBe("interrupted"));
    expect(sent.filter((m) => m.kind === "error")).toEqual([]);
    expect(ev.status).toHaveBeenLastCalledWith("atlas", "прервано");
  });

  it("closing a session mid-request is not an error either: status stays 'stopped', no ⚠️", async () => {
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      await opts.canUseTool("Bash", { command: "node -e 1" }, toolOpts());
      yield { type: "result", subtype: "error_during_execution" };
    };
    const { mgr, reg, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "permission")).toBe(true));
    await mgr.stop("atlas");
    await new Promise((r) => setTimeout(r, 50));
    expect(reg.get("atlas")?.status).toBe("stopped");
    expect(sent.filter((m) => m.kind === "error")).toEqual([]);
  });

  it("a message sent right after 'стоп' (before the turn closed) is still delivered", async () => {
    let turns = 0;
    let release!: () => void;
    const s: Script = async function* (opts, inputs) {
      turns++;
      await inputs.next();
      yield init();
      if (turns === 1) {
        await new Promise<void>((r) => (release = r)); // the turn is still closing when the owner writes again
        yield { type: "result", subtype: "error_during_execution" };
      } else yield done("второй ход");
    };
    const { mgr, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(release).toBeDefined());
    await mgr.interrupt("atlas");
    expect(await mgr.send("atlas", "теперь сделай Y")).toBe("queued");
    release();
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "done" && m.body.includes("второй ход"))).toBe(true));
  });

  it("if the SDK throws after 'стоп' instead of yielding a result, that is not 'сессия упала' either", async () => {
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      await opts.canUseTool("Bash", { command: "node -e 1" }, toolOpts());
      throw new Error("aborted");
    };
    const { mgr, reg, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "permission")).toBe(true));
    await mgr.interrupt("atlas");
    await vi.waitFor(() => expect(reg.get("atlas")?.status).toBe("interrupted"));
    expect(sent.filter((m) => m.kind === "error")).toEqual([]);
  });

  it("a bot turn marks its session as written by the bot (so a stale terminal window gets the /resume hint)", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init("sid-42"); yield done(); };
    const { reg, broker, ev, sdk } = await setup(s);
    const state = new BotState(join(mkdtempSync(join(tmpdir(), "ses-")), "bs.json"));
    await state.load();
    const mgr = new SessionManager({ query: sdk.query, renameSession: sdk.renameSession, reg, broker, llm: vi.fn() as any, ev, max: 3, state });
    await mgr.start("a", "E:\\a", "x");
    await vi.waitFor(() => expect(state.staleFor("sid-42")).toBeDefined());
  });

  it("a limit hit stores the reset time the SDK reported (/later uses it when the limit file is stale)", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init("sid-9"); yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } }; yield done(); };
    const { reg, broker, ev, sdk } = await setup(s);
    const state = new BotState(join(mkdtempSync(join(tmpdir(), "ses-")), "bs.json"));
    await state.load();
    const mgr = new SessionManager({ query: sdk.query, renameSession: sdk.renameSession, reg, broker, llm: vi.fn() as any, ev, max: 3, state });
    await mgr.start("a", "E:\\a", "x");
    await vi.waitFor(() => expect(state.limitReset()).toBe(resetsAt * 1000));
  });

  it("an aborted tool call (SDK signal) withdraws its Telegram request", async () => {
    const ac = new AbortController();
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      await opts.canUseTool("Bash", { command: "x" }, { ...toolOpts(), signal: ac.signal });
      await new Promise(() => {});
    };
    const { mgr, broker, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "permission")).toBe(true));
    ac.abort();
    await vi.waitFor(() => expect(broker.hasPending("atlas")).toBe(false));
  });

  it("a finished or crashed turn leaves no pending request behind", async () => {
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      void opts.canUseTool("Bash", { command: "x" }, toolOpts());
      await new Promise((r) => setTimeout(r, 50));
      throw new Error("boom");
    };
    const { mgr, broker, reg } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(reg.get("atlas")?.status).toBe("error"));
    expect(broker.hasPending("atlas")).toBe(false);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeUndefined());
  });

  it("denies with the user's words on a conditional answer", async () => {
    let decision: any;
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      decision = await opts.canUseTool("Bash", { command: "npm test" }, toolOpts());
      yield done();
    };
    const { mgr, broker, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "permission")).toBe(true));
    broker.answer("atlas", "нет, сначала lint");
    await vi.waitFor(() => expect(decision).toEqual({ behavior: "deny", message: "Пользователь ответил в Telegram: нет, сначала lint" }));
  });

  it("returns an interrupting deny (never allow) when the pending request is cancelled", async () => {
    let decision: any;
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      decision = await opts.canUseTool("Bash", { command: "rm -rf build" }, toolOpts());
      yield done();
    };
    const { mgr, broker, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "permission")).toBe(true));
    broker.cancelAll("restart");
    await vi.waitFor(() => expect(decision?.behavior).toBe("deny"));
    expect(decision.interrupt).toBe(true);
  });

  it("relays AskUserQuestion and returns the free-text answer", async () => {
    let decision: any;
    const questions = [{ question: "Куда ставить скил?", header: "Скил", options: [{ label: "user", description: "" }, { label: "project", description: "" }], multiSelect: false }];
    const s: Script = async function* (opts, inputs) {
      await inputs.next();
      yield init();
      decision = await opts.canUseTool("AskUserQuestion", { questions }, toolOpts());
      yield done();
    };
    const { mgr, broker, sent } = await setup(s);
    await mgr.start("Новый скил", "E:\\skills", "поставь скил");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "question")).toBe(true));
    expect(sent.find((m) => m.kind === "question")!.body).toContain("Куда ставить скил?");
    broker.answer("Новый скил", "в user, но только для этого проекта");
    await vi.waitFor(() => expect(decision?.behavior).toBe("allow"));
    expect(decision.updatedInput.questions).toEqual(questions);
    expect(decision.updatedInput.answers).toEqual({ "Куда ставить скил?": "в user, но только для этого проекта" });
    expect(decision.updatedInput.response).toBe("в user, но только для этого проекта");
  });

  it("queues a message sent while working and delivers it by resuming after the turn ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    const s: Script = async function* (_opts, inputs) {
      const m = await inputs.next();
      seen.push(m.value.message.content[0].text);
      yield init();
      if (seen.length === 1) await gate;
      yield done();
    };
    const { mgr, sdk } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "первое");
    expect(await mgr.send("atlas", "ещё сделай X")).toBe("queued");
    release();
    await vi.waitFor(() => expect(seen).toEqual(["первое", "ещё сделай X"]));
    expect(sdk.calls[1].resume).toBe("s1");
  });

  it("on result sends done, goes idle and frees the slot", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init(); yield text("Сделал."); yield done("Готово: поправил limiter.ts"); };
    const { mgr, reg, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "done")).toBe(true));
    expect(sent.find((m) => m.kind === "done")!.body).toContain("поправил limiter.ts");
    await vi.waitFor(() => expect(reg.get("atlas")?.status).toBe("idle"));
    expect(mgr.activeCount()).toBe(0);
  });

  it("'start new' never resumes an existing record: it picks a fresh name and starts without resume", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init("fresh"); yield done(); };
    const { mgr, reg, sdk } = await setup(s);
    await reg.upsert({ name: "orion", sessionId: "old-term", cwd: "E:\\orion", origin: "terminal", status: "working", queue: [], tgMessageIds: [], updatedAt: 1 });
    const name = await mgr.start("orion", "E:\\orion", "прогони тесты");
    expect(name).toBe("orion-2");
    expect(sdk.calls[0].resume).toBeUndefined();
    await vi.waitFor(() => expect(reg.get("orion-2")?.sessionId).toBe("fresh"));
    expect(reg.get("orion-2")?.origin).toBe("bot");
    expect(reg.get("orion")).toMatchObject({ sessionId: "old-term", origin: "terminal" });
  });

  it("names the Claude Code session after the bot name and stores the session id", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init("abc-123"); yield done(); };
    const { mgr, reg, sdk } = await setup(s);
    await mgr.start("Новый скил", "E:\\skills", "x");
    await vi.waitFor(() => expect(reg.get("Новый скил")?.sessionId).toBe("abc-123"));
    expect(sdk.renameSession).toHaveBeenCalledWith("abc-123", "Новый скил");
  });

  it("connector: no model forced (the terminal's default applies) unless /model stored one; acceptEdits", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init(); yield done(); };
    const { mgr, sdk, reg } = await setup(s);
    await mgr.start("a", "E:\\a", "x");
    await mgr.start("b", "E:\\b", "x", [], "opus");
    expect("model" in sdk.calls[0]).toBe(false);
    expect(sdk.calls[1].model).toBe("opus");
    await vi.waitFor(() => expect(mgr.isActive("a")).toBe(false));
    await reg.update("a", (r) => ({ ...r, model: "sonnet" }));
    await mgr.send("a", "дальше");
    expect(sdk.calls[2].model).toBe("sonnet"); // stored per session by /model
    expect(sdk.calls[0].permissionMode).toBe("default"); // safe default: edits are asked in Telegram
    expect(sdk.calls[0].cwd).toBe("E:\\a");
  });

  it("acceptEdits only when the owner configured it (PERMISSION_MODE)", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init(); yield done(); };
    const { mgr, sdk } = await setup(s, 3, "acceptEdits");
    await mgr.start("a", "E:\\a", "x");
    expect(sdk.calls[0].permissionMode).toBe("acceptEdits");
  });

  it("marks bot sessions for the terminal hook and keeps the inherited environment (env replaces it)", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init(); yield done(); };
    const { mgr, sdk } = await setup(s);
    await mgr.start("a", "E:\\a", "x");
    expect(sdk.calls[0].env.TG_BOT_SESSION).toBe("1");
    expect(sdk.calls[0].env.PATH ?? sdk.calls[0].env.Path).toBe(process.env.PATH ?? process.env.Path);
  });

  it("turns GateGuard off for bot sessions only (the owner approves from Telegram; the gate only adds friction there)", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init(); yield done(); };
    const { mgr, sdk } = await setup(s);
    await mgr.start("a", "E:\\a", "x");
    expect(sdk.calls[0].env.ECC_GATEGUARD).toBe("off");
    expect(process.env.ECC_GATEGUARD).not.toBe("off"); // the daemon's own environment is untouched
  });

  it("on a rejected Pro limit: status limit, one warning, no auto-resume, then offers to continue after reset", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const resetSec = Math.floor(Date.now() / 1000) + 3600;
      const s: Script = async function* (_o, inputs) {
        await inputs.next();
        yield init();
        yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: resetSec, rateLimitType: "five_hour" }, session_id: "s1" };
        yield { type: "result", subtype: "error_during_execution" };
      };
      const { mgr, reg, sent, sdk } = await setup(s);
      await mgr.start("atlas", "E:\\atlas", "x");
      await vi.waitFor(() => expect(reg.get("atlas")?.status).toBe("limit"));
      const warnings = sent.filter((m) => m.kind === "error");
      expect(warnings).toHaveLength(1);
      expect(warnings[0].body).toMatch(/лимит Pro/);
      expect(sent.some((m) => m.kind === "done")).toBe(false);
      await vi.advanceTimersByTimeAsync(3600_000 - 60_000);
      expect(sent.filter((m) => /Лимит обновился/.test(m.body))).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2 * 60_000); // reset + 30 s safety margin has passed
      expect(sent.filter((m) => /Лимит обновился/.test(m.body))).toHaveLength(1);
      expect(sdk.query).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores rate-limit warnings that are not rejections", async () => {
    const s: Script = async function* (_o, inputs) {
      await inputs.next();
      yield init();
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", utilization: 0.9 }, session_id: "s1" };
      yield done();
    };
    const { mgr, reg, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(reg.get("atlas")?.status).toBe("idle"));
    expect(sent.filter((m) => m.kind === "error")).toHaveLength(0);
  });

  it("refuses to resume a session changed outside the bot in the last 10 minutes unless forced", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init("s1"); yield done(); };
    const { mgr, reg, sdk } = await setup(s);
    await reg.upsert({ name: "atlas", sessionId: "s1", cwd: "E:\\a", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: Date.now() - 30 * 60_000 });
    (mgr as any).d.getSessionInfo = vi.fn(async () => ({ sessionId: "s1", lastModified: Date.now() - 3 * 60_000 }));
    await expect(mgr.send("atlas", "продолжай")).rejects.toThrow(/терминал/);
    expect(sdk.query).not.toHaveBeenCalled();
    expect(await mgr.send("atlas", "продолжай", [], "sonnet", true)).toBe("sent");
  });

  it("reports a crashed session instead of going silent", async () => {
    const s: Script = async function* (_o, inputs) { await inputs.next(); yield init(); throw new Error("process exited with code 1\nstack..."); };
    const { mgr, reg, sent } = await setup(s);
    await mgr.start("atlas", "E:\\atlas", "x");
    await vi.waitFor(() => expect(sent.some((m) => m.kind === "error")).toBe(true));
    expect(sent.find((m) => m.kind === "error")!.body).toContain("process exited with code 1");
    expect(sent.find((m) => m.kind === "error")!.body).not.toContain("stack...");
    await vi.waitFor(() => expect(reg.get("atlas")?.status).toBe("error"));
    expect(mgr.activeCount()).toBe(0);
  });
});
