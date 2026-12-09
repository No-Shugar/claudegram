import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BotState } from "../src/bot-state.js";
import { Broker } from "../src/broker.js";
import { COMMAND_MENU, commandFor, enterById, keepWindow, parseCommand, runCommand, runPanel, type CommandDeps } from "../src/commands.js";
import { Channels } from "../src/channels.js";
import { Picks } from "../src/picks.js";
import { Registry } from "../src/registry.js";

describe("parseCommand", () => {
  it.each([
    ["/use 3", { cmd: "use", pick: 3, force: false }],
    ["/use 3!", { cmd: "use", pick: 3, force: true }],
    ["/use", { cmd: "use", force: false }],
    ["/use Atlas info.md", { cmd: "use", name: "Atlas info.md", force: false }],
    ["/sessions 5", { cmd: "sessions", limit: 5 }],
    ["/sessions", { cmd: "sessions" }],
    ["/model opus", { cmd: "model", model: "opus" }],
    ["/later доделай то", { cmd: "later", text: "доделай то" }],
    ["/new E:\\x: прогони тесты", { cmd: "new", cwd: "E:\\x", text: "прогони тесты" }],
    ["/new E:\\x", { cmd: "new", cwd: "E:\\x" }],
    ["/stop", { cmd: "stop" }],
    ["/stopall", { cmd: "stopall" }],
    ["/limit", { cmd: "limit" }],
    ["/status", { cmd: "status" }],
    ["/help", { cmd: "help" }],
    ["/panel", { cmd: "panel" }],
    ["/start", { cmd: "help" }],
    ["/compact", { cmd: "passthrough", text: "/compact" }],
    ["/review src/a.ts", { cmd: "passthrough", text: "/review src/a.ts" }],
  ])("%s", (text, expected) => {
    expect(parseCommand(text)).toEqual(expected);
  });

  it("plain text is not a command", () => {
    expect(parseCommand("привет")).toBeUndefined();
    expect(parseCommand("E:\\x/y")).toBeUndefined();
  });

  it("every menu command has a description", () => {
    expect(COMMAND_MENU.length).toBeGreaterThanOrEqual(10);
    for (const c of COMMAND_MENU) expect(c.description.length).toBeGreaterThan(3);
  });
});

async function deps(over: Partial<CommandDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cmd-"));
  const reg = new Registry(join(dir, "r.json"));
  await reg.load();
  const state = new BotState(join(dir, "s.json"));
  await state.load();
  const picks = new Picks();
  const replies: string[] = [];
  const mgr = {
    start: vi.fn(async (n: string) => n), send: vi.fn(async () => "sent" as const), stop: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}), activeCount: vi.fn(() => 0), isActive: vi.fn(() => false),
  };
  const d: CommandDeps = {
    reg, broker: new Broker(reg), mgr, state, picks,
    reply: vi.fn(async (t: string) => { replies.push(t); return [1]; }),
    exists: vi.fn(async () => true),
    outsideMinutes: vi.fn(async () => undefined),
    ...over,
  };
  return { d, reg, state, picks, mgr, replies };
}

/** A payload as the page of the LAST panel sends it (it carries that panel's stamp). */
const stamped = (state: BotState, raw: string) => raw.replace('"v":1', `"v":1,"p":${state.panelStamp()}`);

const disk = (id: string, title: string) => ({ sessionId: id, summary: title, cwd: "C:\\Users\\owner", lastModified: 1 });

describe("runCommand", () => {
  it("/use 2 enters session 2 of the shown list: current is set, a banner says where", async () => {
    const { d, state, picks, replies, reg } = await deps();
    picks.set([disk("a", "Новый скил"), disk("b", "Atlas info.md")]);
    await runCommand({ cmd: "use", pick: 2, force: false }, d);
    expect(state.current()).toBe("Atlas info.md");
    expect(reg.get("Atlas info.md")?.sessionId).toBe("b");
    expect(replies.join("\n")).toContain("💬 Теперь ты в «Atlas info.md»");
    expect(replies.join("\n")).toContain("/use");
  });

  it("/use N out of range or with no fresh list enters nothing", async () => {
    const { d, state, picks, replies } = await deps();
    await runCommand({ cmd: "use", pick: 1, force: false }, d);
    picks.set([disk("a", "x")]);
    await runCommand({ cmd: "use", pick: 9, force: false }, d);
    expect(state.current()).toBeUndefined();
    expect(replies.every((r) => /Нет такого номера/.test(r))).toBe(true);
  });

  it("/use refuses a session used in a terminal minutes ago, unless /use N!", async () => {
    const { d, state, picks, replies } = await deps({ outsideMinutes: vi.fn(async () => 3) });
    picks.set([disk("a", "x")]);
    await runCommand({ cmd: "use", pick: 1, force: false }, d);
    expect(state.current()).toBeUndefined();
    expect(replies[0]).toMatch(/3 мин назад/);
    expect(replies[0]).toContain("/use 1!");
    await runCommand({ cmd: "use", pick: 1, force: true }, d);
    expect(state.current()).toBe("x");
  });

  it("seen live: after /use N! the next messages are not refused again (the bot took the session over)", async () => {
    const { d, state, picks, reg } = await deps({ outsideMinutes: vi.fn(async () => 3) });
    picks.set([disk("a", "x")]);
    const before = Date.now();
    await runCommand({ cmd: "use", pick: 1, force: true }, d);
    expect(state.current()).toBe("x");
    // the "changed outside the bot" check compares the transcript time with updatedAt: taking over moves it to now
    expect(reg.get("x")!.updatedAt).toBeGreaterThanOrEqual(before);
  });

  it("/use of a session open in a terminal enters it without refusing: messages are queued for that window, no second copy", async () => {
    const { d, state, reg, replies } = await deps({ outsideMinutes: vi.fn(async () => 1) });
    await reg.upsert({ name: "t", sessionId: "s", cwd: "C:\\x", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await runCommand({ cmd: "use", name: "t", force: false }, d);
    expect(state.current()).toBe("t");
    expect(replies.join("\n")).not.toMatch(/мин назад/);
  });

  it("a session button enters the session it names — by id, even if a newer list put another session at its number", async () => {
    const { d, state, picks, reg } = await deps();
    await reg.upsert({ name: "Атлас", sessionId: "a", cwd: "C:\\x", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    picks.set([disk("z", "Другая")]);
    await enterById(d, "a");
    expect(state.current()).toBe("Атлас");
  });

  it("a button for a session on disk the bot has not opened yet: found by id, recorded, entered", async () => {
    const { d, state, reg } = await deps({ findSessionById: vi.fn(async (id: string) => (id === "b" ? disk("b", "Новый скил") : undefined)) });
    await enterById(d, "b");
    expect(state.current()).toBe("Новый скил");
    expect(reg.get("Новый скил")?.sessionId).toBe("b");
  });

  it("seen live: a cg window right after /clear (new session, not on disk, not recorded yet) — its button still enters it", async () => {
    const channels = new Channels();
    await channels.poll({ sid: "fresh", pid: 5, cwd: "C:\\Users\\owner" }, 1);
    const { d, state, reg } = await deps({ channels, findSessionById: vi.fn(async () => undefined) });
    await enterById(d, "fresh");
    expect(state.current()).toBeDefined();
    expect(reg.get(state.current()!)).toMatchObject({ sessionId: "fresh", origin: "terminal", cwd: "C:\\Users\\owner" });
  });

  it("a button from a list shown before /clear (old id) enters the same cg window on its new session", async () => {
    const channels = new Channels();
    await channels.poll({ sid: "before", pid: 5, cwd: "C:\\Users\\owner" }, 1);
    channels.rebind(5, "after");
    const { d, state, reg } = await deps({ channels, findSessionById: vi.fn(async () => undefined) });
    await enterById(d, "before");
    expect(reg.get(state.current()!)).toMatchObject({ sessionId: "after", origin: "terminal" });
  });

  it("a button for a session that no longer exists says so and enters nothing", async () => {
    const { d, state, replies } = await deps({ findSessionById: vi.fn(async () => undefined) });
    await enterById(d, "gone");
    expect(state.current()).toBeUndefined();
    expect(replies.join("\n")).toMatch(/не нашёл/i);
  });

  describe("a session open in a plain window on the PC: offer to close it and take the session", () => {
    const claude = { name: "claude.exe", commandLine: "claude.exe", startedAt: 1 };
    const withWindow = async (busy: boolean, over: Partial<CommandDeps> = {}) => {
      const buttons: { text: string; rows: { text: string; data: string }[][] }[] = [];
      const procs = { info: vi.fn(async (pid: number) => (pid === 77 ? claude : undefined)), kill: vi.fn(async () => {}) };
      const x = await deps({ procs, replyButtons: vi.fn(async (text, rows) => void buttons.push({ text, rows })), ...over } as Partial<CommandDeps>);
      await x.reg.upsert({ name: "t", sessionId: "s", cwd: "C:\\x", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
      await x.state.seeWindow("s", 77, 1000, busy);
      return { ...x, buttons, procs };
    };

    it("both buttons, nothing entered yet, nothing closed", async () => {
      const { d, state, buttons, procs } = await withWindow(false);
      await enterById(d, "s");
      expect(state.current()).toBeUndefined();
      expect(procs.kill).not.toHaveBeenCalled();
      expect(buttons).toHaveLength(1);
      expect(buttons[0].text).toMatch(/открыта в окне на ПК/);
      expect(buttons[0].text).not.toMatch(/оборвётся/);
      expect(buttons[0].rows.flat().map((b) => b.data)).toEqual(["k:s", "w:s"]);
    });

    it("a window mid-step: the question warns the step will be cut", async () => {
      const { d, buttons } = await withWindow(true);
      await enterById(d, "s");
      expect(buttons[0].text).toMatch(/сейчас работает.*оборвётся/);
    });

    it("a cg window takes messages directly: no buttons", async () => {
      const channels = new Channels();
      await channels.poll({ sid: "s", pid: 77, cwd: "C:\\x" }, 1);
      const { d, buttons, state } = await withWindow(false, { channels });
      await enterById(d, "s");
      expect(buttons).toEqual([]);
      expect(state.current()).toBe("t");
    });

    it("«Оставить окно»: entered, messages wait for the window (terminal record)", async () => {
      const { d, state, reg, replies } = await withWindow(false);
      await keepWindow(d, "s");
      expect(state.current()).toBe("t");
      expect(reg.get("t")).toMatchObject({ origin: "terminal" });
      expect(replies.join("\n")).toMatch(/закончится шаг/);
    });
  });

  it("seen live 12:27: a terminal session with no window open is not called «open in the terminal»", async () => {
    const procs = { info: vi.fn(async () => undefined), kill: vi.fn(async () => {}), claudes: vi.fn(async () => []) };
    const { d, reg, replies } = await deps({ procs } as Partial<CommandDeps>);
    await reg.upsert({ name: "t", sessionId: "s", cwd: "C:\\x", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await enterById(d, "s");
    const all = replies.join("\n");
    expect(all).not.toMatch(/открыта в терминале/);
    expect(all).toMatch(/Окна на ПК нет/);
  });

  it("no window, but a Claude the bot does not know runs: entering does not promise a takeover", async () => {
    const procs = { info: vi.fn(async () => undefined), kill: vi.fn(async () => {}), claudes: vi.fn(async () => [{ pid: 55 }]) };
    const { d, reg, replies } = await deps({ procs, replyButtons: vi.fn(async () => {}) } as Partial<CommandDeps>);
    await reg.upsert({ name: "t", sessionId: "s", cwd: "C:\\x", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await enterById(d, "s");
    const all = replies.join("\n");
    expect(all).not.toMatch(/Окна на ПК нет/);
    expect(all).toMatch(/не знает/);
    expect(all).toMatch(/спрошу/);
  });

  it("an unknown Claude and no way to ask (no buttons): entering says messages wait, not «спрошу»", async () => {
    const procs = { info: vi.fn(async () => undefined), kill: vi.fn(async () => {}), claudes: vi.fn(async () => [{ pid: 55 }]) };
    const { d, reg, replies } = await deps({ procs, replyButtons: undefined } as Partial<CommandDeps>);
    await reg.upsert({ name: "t", sessionId: "s", cwd: "C:\\x", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await enterById(d, "s");
    const all = replies.join("\n");
    expect(all).not.toMatch(/спрошу/);
    expect(all).toMatch(/ждать/);
  });

  it("entering a session open in a cg window says the messages go straight into that window", async () => {
    const channels = new Channels();
    await channels.poll({ sid: "s", pid: 1, cwd: "C:\\x" }, 1);
    const { d, reg, replies } = await deps({ channels });
    await reg.upsert({ name: "t", sessionId: "s", cwd: "C:\\x", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await enterById(d, "s");
    const all = replies.join("\n");
    expect(all).toContain("🖥");
    expect(all).not.toMatch(/закончится шаг/);
  });

  it("/use N! on a terminal session = the window is closed: the bot takes it over, the stuck queue is shown back", async () => {
    const { d, state, reg, replies } = await deps();
    await reg.upsert({ name: "t", sessionId: "s", cwd: "C:\\x", origin: "terminal", status: "idle", queue: ["сделай X", "и Y"], tgMessageIds: [], updatedAt: 1 });
    await runCommand({ cmd: "use", name: "t", force: true }, d);
    expect(state.current()).toBe("t");
    expect(reg.get("t")).toMatchObject({ origin: "bot", queue: [] });
    const all = replies.join("\n");
    expect(all).toMatch(/2 сообщ/);
    expect(all).toContain("сделай X");
  });

  it("/use N! keeps the stuck queue if showing it to the owner fails", async () => {
    const { d, reg } = await deps({ reply: vi.fn(async () => { throw new Error("telegram down"); }) });
    await reg.upsert({ name: "t", sessionId: "s", cwd: "C:\\x", origin: "terminal", status: "idle", queue: ["сделай X"], tgMessageIds: [], updatedAt: 1 });
    await runCommand({ cmd: "use", name: "t", force: true }, d).catch(() => undefined);
    expect(reg.get("t")?.queue).toEqual(["сделай X"]);
  });

  it("/use alone leaves the session (bot menu)", async () => {
    const { d, state, replies } = await deps();
    await state.setCurrent("x");
    await runCommand({ cmd: "use", force: false }, d);
    expect(state.current()).toBeUndefined();
    expect(replies[0]).toContain("🏠");
  });

  it("/use <title> finds a session that exists only on disk", async () => {
    const { d, state, reg } = await deps({ findDisk: vi.fn(async () => [disk("zz", "Atlas info.md"), disk("yy", "другая")]) });
    await runCommand({ cmd: "use", name: "atlas info.md", force: false }, d);
    expect(state.current()).toBe("Atlas info.md");
    expect(reg.get("Atlas info.md")?.sessionId).toBe("zz");
  });

  it("a photo captioned /stop is a bot command; an unknown /x with a photo goes on as a message", async () => {
    expect(commandFor({ text: "/stop", images: ["p.jpg"] })).toEqual({ cmd: "stop" });
    expect(commandFor({ text: "/review это", images: ["p.jpg"] })).toBeUndefined();
    expect(commandFor({ text: "/review это", images: [] })).toEqual({ cmd: "passthrough", text: "/review это" });
  });

  it("/use <name> enters a session the bot knows", async () => {
    const { d, state, reg } = await deps();
    await reg.upsert({ name: "claudegram", sessionId: "s", cwd: "E:\\claudegram", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await runCommand({ cmd: "use", name: "claudegram", force: false }, d);
    expect(state.current()).toBe("claudegram");
  });

  it("/stop with no current session: nothing to interrupt", async () => {
    const { d, mgr, replies } = await deps();
    await runCommand({ cmd: "stop" }, d);
    expect(mgr.interrupt).not.toHaveBeenCalled();
    expect(replies[0]).toMatch(/нечего прерывать/i);
  });

  it("/stop interrupts the current session", async () => {
    const { d, mgr, state } = await deps();
    await state.setCurrent("x");
    await runCommand({ cmd: "stop" }, d);
    expect(mgr.interrupt).toHaveBeenCalledWith("x");
  });

  it("an unknown /x goes to the current session; with none it asks to pick one", async () => {
    const { d, mgr, state, replies, reg } = await deps();
    await runCommand({ cmd: "passthrough", text: "/compact" }, d);
    expect(mgr.send).not.toHaveBeenCalled();
    expect(replies[0]).toMatch(/Сначала выбери сессию/);
    await reg.upsert({ name: "x", sessionId: "s", cwd: "E:\\x", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await state.setCurrent("x");
    await runCommand({ cmd: "passthrough", text: "/compact" }, d);
    expect((mgr.send as any).mock.calls[0].slice(0, 2)).toEqual(["x", "/compact"]);
  });

  it("/new starts a session in the folder and makes it current", async () => {
    const { d, mgr, state } = await deps();
    await runCommand({ cmd: "new", cwd: "E:\\orion", text: "прогони тесты" }, d);
    expect((mgr.start as any).mock.calls[0].slice(0, 3)).toEqual(["orion", "E:\\orion", "прогони тесты"]);
    expect(state.current()).toBe("orion");
  });

  it("/new into a folder that does not exist yet creates it", async () => {
    const made: string[] = [];
    const { d, mgr } = await deps({ exists: vi.fn(async () => false), mkdir: async (p: string) => void made.push(p) });
    await runCommand({ cmd: "new", cwd: "C:\\proj\\idea", text: "начни" }, d);
    expect(made).toEqual(["C:\\proj\\idea"]);
    expect((mgr.start as any).mock.calls[0].slice(0, 3)).toEqual(["idea", "C:\\proj\\idea", "начни"]);
  });

  describe("/panel and what the panel sends back", () => {
    const list = [disk("a", "Первая"), disk("b", "Вторая")];
    const panelDeps = (over: Partial<CommandDeps> = {}) =>
      deps({ panelUrl: "https://x.github.io/p/", replyPanel: vi.fn(async () => {}), listDiskSessions: vi.fn(async () => list), ...over });

    it("without PANEL_URL it says the panel is not set up", async () => {
      const { d, replies } = await deps();
      await runCommand({ cmd: "panel" }, d);
      expect(replies[0]).toMatch(/не настроена/);
    });

    it("sends the button with the snapshot in the URL and remembers which session is which number", async () => {
      const { d, state } = await panelDeps();
      await runCommand({ cmd: "panel" }, d);
      const [, url] = (d.replyPanel as any).mock.calls[0];
      expect(url).toMatch(/^https:\/\/x\.github\.io\/p\/#d=[A-Za-z0-9_-]+$/);
      const snap = JSON.parse(Buffer.from(url.split("#d=")[1], "base64url").toString("utf8"));
      expect(snap.s.map((x: any) => x.title)).toEqual(["Первая", "Вторая"]);
      expect(state.panelEntries().map((e) => e.id)).toEqual(["a", "b"]);
    });

    it("«use» enters the session behind that number of the panel the owner saw — not the last /sessions list", async () => {
      const { d, state, picks } = await panelDeps();
      await runCommand({ cmd: "panel" }, d);
      picks.set([disk("zzz", "Чужая")]); // a newer /sessions list must not change what the panel's numbers mean
      await runPanel(stamped(state, '{"v":1,"a":"use","n":2}'), d);
      expect(state.current()).toBe("Вторая");
    });

    it("«send» enters and sends the task; «later» enters and schedules it", async () => {
      const scheduleLater = vi.fn(async () => "⏰ запланировал");
      const { d, mgr, replies, state } = await panelDeps({ scheduleLater });
      await runCommand({ cmd: "panel" }, d);
      await runPanel(stamped(state, '{"v":1,"a":"send","n":1,"t":"прогони тесты"}'), d);
      expect((mgr.send as any).mock.calls[0].slice(0, 2)).toEqual(["Первая", "прогони тесты"]);
      await runPanel(stamped(state, '{"v":1,"a":"later","n":2,"t":"доделай"}'), d);
      expect(scheduleLater).toHaveBeenCalledWith("Вторая", "доделай");
      expect(replies.join("\n")).toContain("⏰ запланировал");
    });

    it("«send» to a session open in a terminal is queued for that window", async () => {
      const { d, mgr, reg, state } = await panelDeps();
      await reg.upsert({ name: "Первая", sessionId: "a", cwd: "C:\\x", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
      await runCommand({ cmd: "panel" }, d);
      await runPanel(stamped(state, '{"v":1,"a":"send","n":1,"t":"ещё"}'), d);
      expect(mgr.send).not.toHaveBeenCalled();
      expect(reg.get("Первая")?.queue).toEqual(["ещё"]);
    });

    it("refused entry (used in a terminal minutes ago) sends nothing", async () => {
      const { d, mgr, state } = await panelDeps({ outsideMinutes: vi.fn(async () => 2) });
      await runCommand({ cmd: "panel" }, d);
      await runPanel(stamped(state, '{"v":1,"a":"send","n":1,"t":"x"}'), d);
      expect(state.current()).toBeUndefined();
      expect(mgr.send).not.toHaveBeenCalled();
    });

    it("an older panel (a newer /panel was sent since) is refused, nothing runs", async () => {
      const { d, mgr, state, replies } = await panelDeps();
      await runCommand({ cmd: "panel" }, d);
      const old = stamped(state, '{"v":1,"a":"send","n":1,"t":"x"}');
      await new Promise((r) => setTimeout(r, 5));
      await runCommand({ cmd: "panel" }, d);
      await runPanel(old, d);
      expect(mgr.send).not.toHaveBeenCalled();
      expect(replies.at(-1)).toMatch(/устарел/);
    });

    it("garbage or a number outside the panel does nothing but explain", async () => {
      const { d, mgr, state, replies } = await panelDeps();
      await runCommand({ cmd: "panel" }, d);
      await runPanel("<script>", d);
      await runPanel(stamped(state, '{"v":1,"a":"use","n":3}'), d);
      expect(state.current()).toBeUndefined();
      expect(mgr.send).not.toHaveBeenCalled();
      expect(replies.slice(-2).every((r) => r.startsWith("⚠️"))).toBe(true);
    });
  });

  it("/help lists the commands", async () => {
    const { d, replies } = await deps();
    await runCommand({ cmd: "help" }, d);
    for (const c of ["/sessions", "/use", "/stop", "/limit", "/later"]) expect(replies[0]).toContain(c);
  });
});

