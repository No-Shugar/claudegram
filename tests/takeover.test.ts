import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BotState } from "../src/bot-state.js";
import { Broker } from "../src/broker.js";
import { Channels } from "../src/channels.js";
import type { CommandDeps } from "../src/commands.js";
import { Registry } from "../src/registry.js";
import { adoptIfClosed, liveWindows, takeOver, type ProcInfo, type Procs } from "../src/takeover.js";

const CLAUDE: ProcInfo = { name: "claude.exe", commandLine: '"C:\\Users\\me\\.local\\bin\\claude.exe"', startedAt: 500 };

/** A fake process table: kill removes the pid unless it is stuck. */
function fakeProcs(table: Record<number, ProcInfo>, stuck = false) {
  const killed: number[] = [];
  const procs: Procs = {
    info: async (pid) => table[pid],
    claudes: async () => Object.entries(table).filter(([, p]) => /claude/i.test(p.name + p.commandLine)).map(([c, p]) => ({ pid: Number(c), parentPid: p.parentPid })),
    children: async (pid) => Object.entries(table).filter(([, p]) => p.parentPid === pid).map(([c, p]) => ({ pid: Number(c), name: p.name })),
    kill: async (pid) => {
      killed.push(pid);
      if (!stuck) delete table[pid];
    },
  };
  return { procs, killed };
}

async function setup(table: Record<number, ProcInfo>, stuck = false) {
  const dir = mkdtempSync(join(tmpdir(), "to-"));
  const reg = new Registry(join(dir, "r.json"));
  await reg.load();
  const state = new BotState(join(dir, "s.json"));
  await state.load();
  const replies: string[] = [];
  const mgr = {
    start: vi.fn(async (n: string) => n), send: vi.fn(async () => "sent" as const), stop: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}), activeCount: vi.fn(() => 0), isActive: vi.fn(() => false),
  };
  const { procs, killed } = fakeProcs(table, stuck);
  const d = {
    reg, broker: new Broker(reg), mgr, state, picks: undefined as any,
    reply: vi.fn(async (t: string) => { replies.push(t); return [1]; }),
    exists: vi.fn(async () => true),
    procs, waitMs: 60, stepMs: 5,
  } as unknown as CommandDeps & { procs: Procs; waitMs: number; stepMs: number };
  await reg.upsert({ name: "atlas", sessionId: "s1", cwd: "E:\\atlas", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
  return { d, reg, state, replies, mgr, killed };
}

describe("liveWindows: is each recorded pid still that session's Claude?", () => {
  it("yes for claude.exe (or node running Claude Code) started before the hook saw it", async () => {
    const { state, d } = await setup({ 77: CLAUDE, 78: { name: "node.exe", commandLine: "node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js", startedAt: 500 } });
    await state.seeWindow("s1", 77, 1000, true);
    expect(await liveWindows(state, d.procs, "s1")).toEqual([{ pid: 77, busy: true }]);
    await state.seeWindow("s2", 78, 1000);
    expect(await liveWindows(state, d.procs, "s2")).toEqual([{ pid: 78, busy: false }]);
  });

  it("no for another program, a reused pid, a gone one, an unreadable start time, or any node with 'claude' in its path", async () => {
    const { state, d } = await setup({
      70: { ...CLAUDE, name: "chrome.exe", commandLine: "chrome" },
      71: { ...CLAUDE, startedAt: 5000 },
      73: { ...CLAUDE, startedAt: NaN },
      74: { name: "node.exe", commandLine: "node dist\\daemon.js E:\\claudegram", startedAt: 500 },
    });
    for (const [sid, pid] of [["a", 70], ["b", 71], ["c", 72], ["d", 73], ["e", 74]] as const) {
      await state.seeWindow(sid, pid, 1000);
      expect(await liveWindows(state, d.procs, sid), sid).toEqual([]);
    }
  });
});

describe("takeOver: close the PC window, the bot runs the session", () => {
  it("kills only the verified window, then the owner is in the session and the bot owns it", async () => {
    const { d, reg, state, replies, killed } = await setup({ 77: CLAUDE });
    await state.seeWindow("s1", 77, 1000);
    expect(await takeOver(d, "s1")).toBe("taken");
    expect(killed).toEqual([77]);
    expect(reg.get("atlas")).toMatchObject({ origin: "bot" });
    expect(reg.get("atlas")!.updatedAt).toBeGreaterThan(1); // the outside-change guard starts from now
    expect(state.current()).toBe("atlas");
    expect(state.windowsOf("s1")).toEqual([]);
    expect(replies.at(-1)).toMatch(/Теперь ты в «atlas»/);
  });

  it("a reused pid is never killed; the window is gone, so the session is just taken", async () => {
    const { d, state, killed } = await setup({ 77: { name: "chrome.exe", commandLine: "chrome", startedAt: 9000 } });
    await state.seeWindow("s1", 77, 1000);
    expect(await takeOver(d, "s1")).toBe("taken");
    expect(killed).toEqual([]);
  });

  it("a window that does not close: the owner is told, the session is not taken", async () => {
    const { d, reg, state, replies } = await setup({ 77: CLAUDE }, true);
    await state.seeWindow("s1", 77, 1000);
    expect(await takeOver(d, "s1")).toBe("failed");
    expect(reg.get("atlas")).toMatchObject({ origin: "terminal" });
    expect(state.current()).toBeUndefined();
    expect(replies.at(-1)).toMatch(/Не смог закрыть окно/);
  });

  it("messages that waited for the window go into the session first, without the outside-change refusal", async () => {
    const { d, reg, state, mgr } = await setup({ 77: CLAUDE });
    await reg.update("atlas", (x) => ({ ...x, queue: ["первое", "второе"] }));
    await state.seeWindow("s1", 77, 1000);
    await takeOver(d, "s1");
    expect(mgr.send).toHaveBeenCalledWith("atlas", "первое\n\nвторое", [], undefined, true);
    expect(reg.get("atlas")!.queue).toEqual([]);
  });

  it("two windows on the session: both are closed (no copy left running)", async () => {
    const { d, state, killed } = await setup({ 77: CLAUDE, 88: CLAUDE });
    await state.seeWindow("s1", 77, 1000);
    await state.seeWindow("s1", 88, 1000);
    expect(await takeOver(d, "s1")).toBe("taken");
    expect(killed.sort()).toEqual([77, 88]);
  });

  it("re-checked right before the kill: a pid that changed hands after the question is not killed", async () => {
    const table: Record<number, ProcInfo> = { 77: CLAUDE };
    const { d, state, killed } = await setup(table);
    await state.seeWindow("s1", 77, 1000);
    let calls = 0;
    const info = d.procs.info;
    // first look: the window; second look (just before the kill): another program got the pid
    d.procs.info = async (pid) => (++calls === 1 ? info(pid) : { name: "chrome.exe", commandLine: "chrome", startedAt: 9000 });
    expect(await liveWindows(state, d.procs, "s1")).toHaveLength(1); // when the question was asked
    expect(await takeOver(d, "s1")).toBe("taken");
    expect(killed).toEqual([]);
  });

  it("nothing to close: says the window is already closed", async () => {
    const { d, replies } = await setup({});
    expect(await takeOver(d, "s1")).toBe("taken");
    expect(replies.at(-1)).toMatch(/уже закрыто/);
  });

  it("an old button tapped after the session was opened in cg: the cg window is never closed", async () => {
    const { d, state, killed, replies } = await setup({ 77: CLAUDE });
    await state.seeWindow("s1", 77, 1000);
    const channels = new Channels();
    await channels.poll({ sid: "s1", pid: 77, cwd: "E:\\atlas" }, 1);
    (d as any).channels = channels;
    expect(await takeOver(d, "s1")).toBe("cg");
    expect(killed).toEqual([]);
    expect(replies.at(-1)).toMatch(/cg/);
  });

  it("a cg window's pid on the same session is skipped even when the channel is quiet", async () => {
    const { d, state, killed } = await setup({ 77: CLAUDE, 88: CLAUDE });
    await state.seeWindow("s1", 77, 1000);
    await state.seeWindow("s1", 88, 1000);
    const channels = new Channels();
    await channels.poll({ sid: "other", pid: 88, cwd: "E:\\atlas" }, 1); // pid 88 is a cg window
    (d as any).channels = channels;
    await takeOver(d, "s1");
    expect(killed).toEqual([77]);
  });

  it("queued messages that fail to go in are shown back, never lost", async () => {
    const { d, reg, state, mgr, replies } = await setup({ 77: CLAUDE });
    await reg.update("atlas", (x) => ({ ...x, queue: ["важное"] }));
    await state.seeWindow("s1", 77, 1000);
    mgr.send.mockRejectedValueOnce(new Error("limit"));
    expect(await takeOver(d, "s1")).toBe("taken");
    expect(replies.join("\n")).toContain("важное");
    expect(reg.get("atlas")!.queue).toEqual([]);
  });

  describe("the window's tab: its shell is closed too, so no dead tab is left (seen live: it printed mouse codes)", () => {
    const shell = (name: string, startedAt = 100) => ({ name, commandLine: name, startedAt, parentPid: 1 });

    it.each(["powershell.exe", "pwsh.exe", "cmd.exe"])("Claude started from %s with nothing else in it: both closed, Claude first", async (sh) => {
      const { d, state, killed } = await setup({ 50: shell(sh), 77: { ...CLAUDE, parentPid: 50 }, 51: { name: "conhost.exe", commandLine: "", startedAt: 100, parentPid: 50 } });
      await state.seeWindow("s1", 77, 1000);
      await takeOver(d, "s1");
      expect(killed).toEqual([77, 50]);
    });

    it("re-checked right before its kill: something started in that shell meanwhile → the shell stays", async () => {
      const table: Record<number, ProcInfo> = { 50: shell("powershell.exe"), 77: { ...CLAUDE, parentPid: 50 } };
      const { d, state, killed } = await setup(table);
      await state.seeWindow("s1", 77, 1000);
      const kill = d.procs.kill;
      d.procs.kill = async (pid) => {
        await kill(pid);
        if (pid === 77) table[60] = { name: "python.exe", commandLine: "python", startedAt: 2000, parentPid: 50 }; // the owner ran something
      };
      await takeOver(d, "s1");
      expect(killed).toEqual([77]);
    });

    it("never: a parent that is not a shell (the bot itself, explorer), a shell running something else too, or a shell younger than Claude", async () => {
      for (const table of [
        { 50: { ...shell("node.exe"), commandLine: "node dist\\daemon.js" }, 77: { ...CLAUDE, parentPid: 50 } },
        { 50: shell("explorer.exe"), 77: { ...CLAUDE, parentPid: 50 } },
        { 50: shell("powershell.exe"), 77: { ...CLAUDE, parentPid: 50 }, 60: { name: "python.exe", commandLine: "python", startedAt: 100, parentPid: 50 } },
        { 50: shell("cmd.exe", 9999), 77: { ...CLAUDE, parentPid: 50 } },
      ] as Record<number, ProcInfo>[]) {
        const { d, state, killed } = await setup(table);
        await state.seeWindow("s1", 77, 1000);
        await takeOver(d, "s1");
        expect(killed).toEqual([77]);
      }
    });
  });

  it("an unknown session id: missing, nothing killed", async () => {
    const { d, killed } = await setup({ 77: CLAUDE });
    expect(await takeOver(d, "nope")).toBe("missing");
    expect(killed).toEqual([]);
  });
});

describe("adoptIfClosed: a terminal session's message, and no window has it open", () => {
  it("no window, no Claude the bot does not know: the bot takes it at once and the message goes in", async () => {
    const { d, reg, mgr, replies } = await setup({});
    await reg.update("atlas", (r) => ({ ...r, queue: ["привет"] }));
    expect(await adoptIfClosed(d, "s1")).toBe("taken");
    expect(reg.get("atlas")?.origin).toBe("bot");
    expect(mgr.send).toHaveBeenCalled();
    expect(replies.join("\n")).toMatch(/Теперь ты в «atlas»/);
  });

  it("its plain window is open: nothing taken (the message waits for that window)", async () => {
    const { d, state, reg } = await setup({ 77: CLAUDE });
    await state.seeWindow("s1", 77, 1000);
    expect(await adoptIfClosed(d, "s1")).toBe("window");
    expect(reg.get("atlas")?.origin).toBe("terminal");
  });

  it("a cg window has it: nothing taken", async () => {
    const { d, reg } = await setup({});
    const ch = new Channels();
    await ch.poll({ sid: "s1", pid: 90, cwd: "E:\\atlas" }, 1);
    (d as any).channels = ch;
    expect(await adoptIfClosed(d, "s1")).toBe("window");
    expect(reg.get("atlas")?.origin).toBe("terminal");
  });

  it("a Claude runs that the bot never saw (opened while it was down?): asks with buttons, takes nothing", async () => {
    const { d, reg } = await setup({ 55: CLAUDE });
    const asked: string[] = [];
    (d as any).replyButtons = async (t: string, rows: { text: string; data: string }[][]) => void asked.push(t, ...rows.flat().flatMap((b) => [b.data, b.text]));
    expect(await adoptIfClosed(d, "s1")).toBe("ask");
    expect(asked).toContain("k:s1");
    expect(asked).toContain("w:s1");
    expect(asked).toContain("Забрать всё равно");
    expect(asked).toContain("Ждать окно");
    expect(asked[0]).toMatch(/не закроет/);
    expect(asked[0]).toMatch(/две копии/);
    expect(reg.get("atlas")?.origin).toBe("terminal");
  });

  it("Claudes the bot knows (other sessions' windows, cg windows, its own) do not count as unknown", async () => {
    const { d, state, reg } = await setup({
      60: CLAUDE, 61: CLAUDE, 62: { ...CLAUDE, parentPid: process.pid },
    });
    await state.seeWindow("other", 60, 1000);
    const ch = new Channels();
    await ch.poll({ sid: "cgsess", pid: 61, cwd: "E:\\x" }, 1);
    (d as any).channels = ch;
    expect(await adoptIfClosed(d, "s1")).toBe("taken");
    expect(reg.get("atlas")?.origin).toBe("bot");
  });

  it("a pid the bot once knew, now reused by a newer Claude, is unknown again (never two copies)", async () => {
    const { d, state, reg } = await setup({ 60: { ...CLAUDE, startedAt: 5000 } }); // started after the hook saw pid 60
    await state.seeWindow("other", 60, 1000);
    (d as any).replyButtons = async () => undefined;
    expect(await adoptIfClosed(d, "s1")).toBe("ask");
    expect(reg.get("atlas")?.origin).toBe("terminal");
  });

  it("no way to ask (no buttons): keeps waiting for the window, never silent", async () => {
    const { d, reg } = await setup({ 55: CLAUDE });
    expect(await adoptIfClosed(d, "s1")).toBe("window");
    expect(reg.get("atlas")?.origin).toBe("terminal");
  });

  it("«Забрать всё равно» after the ask: taken, but never told «окно закрыто» while that Claude still runs", async () => {
    const { d, reg, replies, killed } = await setup({ 55: CLAUDE });
    expect(await takeOver(d, "s1")).toBe("taken");
    expect(killed).toEqual([]);
    expect(reg.get("atlas")?.origin).toBe("bot");
    expect(replies.join("\n")).not.toMatch(/уже закрыто/);
    expect(replies.join("\n")).toMatch(/две копии/);
  });

  it("a known window closed, but a Claude the bot does not know still runs: warned too", async () => {
    const { d, state, replies, killed } = await setup({ 77: CLAUDE, 55: CLAUDE });
    await state.seeWindow("s1", 77, 1000);
    expect(await takeOver(d, "s1")).toBe("taken");
    expect(killed).toContain(77);
    expect(killed).not.toContain(55);
    expect(replies.join("\n")).toMatch(/Окно на ПК закрыто/);
    expect(replies.join("\n")).toMatch(/две копии/);
  });

  it("cannot list processes: asks instead of guessing", async () => {
    const { d, reg } = await setup({});
    delete (d.procs as any).claudes;
    (d as any).replyButtons = async () => undefined;
    expect(await adoptIfClosed(d, "s1")).toBe("ask");
    expect(reg.get("atlas")?.origin).toBe("terminal");
  });
});
