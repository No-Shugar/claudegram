import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { act, type ActionDeps } from "../src/actions.js";
import { Broker } from "../src/broker.js";
import { Channels } from "../src/channels.js";
import { Picks } from "../src/picks.js";
import { Registry } from "../src/registry.js";
import type { Inbound } from "../src/route.js";

const inb = (text: string): Inbound => ({ text, images: [], fromVoice: false });

async function deps(over: Partial<ActionDeps["mgr"]> = {}) {
  const reg = new Registry(join(mkdtempSync(join(tmpdir(), "act-")), "r.json"));
  await reg.load();
  const broker = new Broker(reg);
  const replies: string[] = [];
  const mgr = {
    start: vi.fn(async () => {}), send: vi.fn(async () => "sent" as const), stop: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}), activeCount: vi.fn(() => 0), isActive: vi.fn(() => false), ...over,
  };
  const d: ActionDeps = { reg, broker, mgr, reply: vi.fn(async (t: string) => { replies.push(t); return [1]; }), exists: vi.fn(async () => true) };
  return { d, reg, broker, mgr, replies };
}

describe("session list from disk", () => {
  const disk = [
    { sessionId: "s1", summary: "fix GateGuard", customTitle: "Новый скил", lastModified: Date.parse("2026-11-28T13:30:00Z"), cwd: "C:\\Users\\owner", firstPrompt: "поставь скил" },
    { sessionId: "svc", summary: "", lastModified: Date.parse("2026-11-28T13:29:00Z"), cwd: "E:\\claudegram", firstPrompt: "Известные сессии: нет\nСообщение: статус" },
    { sessionId: "s2", summary: "тг бот", lastModified: Date.parse("2026-11-28T12:00:00Z"), cwd: "C:\\Users\\owner", firstPrompt: "давай бота" },
    { sessionId: "svc2", summary: "", lastModified: Date.parse("2026-11-28T11:59:00Z"), cwd: "E:\\claudegram", firstPrompt: "Ответ владельца: да" },
    { sessionId: "s3", summary: "атлас", lastModified: Date.parse("2026-11-27T10:00:00Z"), cwd: "C:\\Users\\owner" },
    { sessionId: "s4", summary: "старая", lastModified: Date.parse("2026-11-20T10:00:00Z"), cwd: "C:\\Users\\owner" },
  ];

  // what /resume shows (interactive) vs SDK/programmatic sessions: the bot's own, its Haiku calls, CLI helpers
  const programmatic = [
    { sessionId: "bot5", summary: "", customTitle: "claudegram-5", lastModified: Date.parse("2026-11-28T13:40:00Z"), cwd: "E:\\claudegram", firstPrompt: "Выполни через Bash" },
    { sessionId: "helper", summary: "Below is a conversation log", lastModified: Date.parse("2026-11-28T13:41:00Z"), cwd: "C:\\Users\\owner", firstPrompt: "Below is a conversation log from a Claude Code session" },
  ];
  const lister = () => vi.fn(async (o: { programmatic: boolean }) => (o.programmatic ? [...disk, ...programmatic] : disk.filter((s) => !s.sessionId.startsWith("svc"))));

  it("shows what /resume shows plus the bot's own sessions — never CLI helper or service sessions", async () => {
    const { d, reg, replies } = await deps();
    await reg.upsert({ name: "claudegram-5", sessionId: "bot5", cwd: "E:\\claudegram", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "intent", intent: { intent: "sessions" } }, inb("x"), { ...d, listDiskSessions: lister() });
    const out = replies.join("\n");
    expect(out).toContain("claudegram-5");
    expect(out).not.toContain("Below is a conversation log");
    expect(out).not.toMatch(/Известные сессии|Ответ владельца/);
  });

  it("«последние три сессии в C:\\Users\\owner»: real sessions from disk, newest first, no service calls", async () => {
    const { d, replies } = await deps();
    const listDiskSessions = lister();
    await act({ to: "intent", intent: { intent: "sessions", cwd: "C:\\Users\\owner", limit: 3 } }, inb("x"), { ...d, listDiskSessions });
    expect((listDiskSessions.mock.calls[0] as any)[0].dir).toBe("C:\\Users\\owner");
    const out = replies.join("\n");
    expect(out).toContain("C:\\Users\\owner");
    const items = out.split("\n").filter((l) => /^\d+\./.test(l));
    expect(items).toHaveLength(3);
    expect(items[0]).toContain("Новый скил");
    expect(items[1]).toContain("тг бот");
    expect(items[2]).toContain("атлас");
    expect(out).not.toMatch(/Известные сессии|Ответ владельца/);
  });

  it("without a folder: across all projects, each line says where; default count is 10", async () => {
    const { d, replies } = await deps();
    const listDiskSessions = lister();
    await act({ to: "intent", intent: { intent: "sessions" } }, inb("x"), { ...d, listDiskSessions });
    expect((listDiskSessions.mock.calls[0] as any)[0].dir).toBeUndefined();
    const items = replies.join("\n").split("\n").filter((l) => /^\d+\./.test(l));
    expect(items).toHaveLength(4);
    expect(items[0]).toContain("owner");
  });

  it("with buttons: one message, one tap-to-enter button per session (data = its session id), 🖥 on cg windows", async () => {
    const { d, replies } = await deps();
    const picks = new Picks();
    const sent: { text: string; rows: { text: string; data: string }[][] }[] = [];
    const channels = new Channels();
    await channels.poll({ sid: "s2", pid: 1, cwd: "C:\\Users\\owner" }, 1);
    await act({ to: "intent", intent: { intent: "sessions", cwd: "C:\\Users\\owner", limit: 3 } }, inb("x"), {
      ...d, picks, channels, listDiskSessions: lister(), replyButtons: async (text, rows) => void sent.push({ text, rows }),
    });
    expect(replies).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/Последние 3/);
    expect(sent[0].rows.map((r) => r[0].data)).toEqual(["s:s1", "s:s2", "s:s3"]);
    expect(sent[0].rows[0][0].text).toMatch(/^1\. Новый скил/);
    expect(sent[0].rows[1][0].text).toMatch(/🖥/);
    expect(sent[0].rows[0][0].text).not.toMatch(/🖥/);
    expect(picks.get(2)?.sessionId).toBe("s2"); // typing «2» still works
  });

  it("a fresh cg window (nothing said yet, so not on disk) is still listed, on top, with 🖥", async () => {
    const { d, reg } = await deps();
    const sent: { text: string; rows: { text: string; data: string }[][] }[] = [];
    const channels = new Channels();
    await channels.poll({ sid: "fresh", pid: 1, cwd: "E:\\atlas" }, 1);
    await reg.upsert({ name: "atlas", sessionId: "fresh", cwd: "E:\\atlas", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    const picks = new Picks();
    await act({ to: "intent", intent: { intent: "sessions" } }, inb("x"), { ...d, picks, channels, listDiskSessions: lister(), replyButtons: async (text, rows) => void sent.push({ text, rows }) });
    expect(sent[0].rows[0][0]).toMatchObject({ data: "s:fresh" });
    expect(sent[0].rows[0][0].text).toMatch(/^1\. atlas.*🖥/);
    // same-folder windows must be told apart: when the window was opened and its session id's start
    expect(sent[0].rows[0][0].text).toMatch(/окно \d\d:\d\d · fres/);
    expect(picks.get(1)?.sessionId).toBe("fresh");
  });

  it("a shown list is remembered for numbered picks", async () => {
    const { d } = await deps();
    const picks = new Picks();
    await act({ to: "intent", intent: { intent: "sessions", cwd: "C:\\Users\\owner", limit: 3 } }, inb("x"), { ...d, picks, listDiskSessions: lister() });
    expect(picks.get(1)?.sessionId).toBe("s1");
    expect(picks.get(3)?.sessionId).toBe("s3");
  });

  it("clarify between same-titled sessions is NUMBERED with date and folder, and remembers the request", async () => {
    const { d, replies } = await deps();
    const picks = new Picks();
    const twins = [
      { sessionId: "new", summary: "Atlas info.md", cwd: "C:\\Users\\owner", lastModified: Date.parse("2026-11-28T04:30:00Z") },
      { sessionId: "old", summary: "Atlas info.md", cwd: "C:\\Users\\owner", lastModified: Date.parse("2026-11-20T10:00:00Z") },
    ];
    await act({ to: "clarify", candidates: ["Atlas info.md", "Atlas info.md"], disk: twins, intent: { intent: "open", text: "посмотри" } }, inb("x"), { ...d, picks });
    const items = replies.join("\n").split("\n").filter((l) => /^\d+\./.test(l));
    expect(items).toHaveLength(2);
    expect(items[0]).not.toBe(items[1]); // the dates tell them apart
    expect(picks.get(2)?.sessionId).toBe("old");
    expect(picks.pendingIntent()).toMatchObject({ text: "посмотри" });
  });

  it("opening a disk session whose title is already taken by ANOTHER session gives it its own name", async () => {
    const { d, reg, mgr } = await deps();
    await reg.upsert({ name: "Atlas info.md", sessionId: "new", cwd: "C:\\Users\\owner", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "intent", intent: { intent: "open", session: "Atlas info.md", text: "посмотри" }, found: { sessionId: "old", summary: "Atlas info.md", cwd: "C:\\Users\\owner", lastModified: 1 } }, inb("посмотри"), d);
    expect(reg.get("Atlas info.md")?.sessionId).toBe("new"); // untouched
    expect(reg.get("Atlas info.md-2")?.sessionId).toBe("old");
    expect((mgr.send as any).mock.calls[0][0]).toBe("Atlas info.md-2");
  });

  it("opening a disk session the bot already knows reuses its record", async () => {
    const { d, reg, mgr } = await deps();
    await reg.upsert({ name: "мой скил", sessionId: "old", cwd: "C:\\Users\\owner", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "intent", intent: { intent: "open", session: "Atlas info.md", text: "посмотри" }, found: { sessionId: "old", summary: "Atlas info.md", cwd: "C:\\Users\\owner", lastModified: 1 } }, inb("посмотри"), d);
    expect((mgr.send as any).mock.calls[0][0]).toBe("мой скил");
    expect(reg.all()).toHaveLength(1);
  });

  it("seen live: «открой сессию по пути E:\\claudegram» (folder, no name) lists that folder's sessions, never throws", async () => {
    const { d, replies } = await deps();
    const listDiskSessions = vi.fn(async () => disk);
    await act({ to: "intent", intent: { intent: "open", cwd: "E:\\claudegram" } }, inb("x"), { ...d, listDiskSessions });
    expect((listDiskSessions.mock.calls[0] as any)[0].dir).toBe("E:\\claudegram");
    expect(replies.join("\n")).toContain("🗂");
    expect(replies.join("\n")).not.toContain("⚠️");
  });

  it("«останови все» interrupts every running bot session", async () => {
    const { d, mgr, reg, replies } = await deps({ isActive: vi.fn((n: string) => n === "a" || n === "b") });
    for (const n of ["a", "b", "c"]) await reg.upsert({ name: n, cwd: "E:\\" + n, origin: "bot", status: "working", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "intent", intent: { intent: "stopall" } }, inb("x"), d);
    expect((mgr.interrupt as any).mock.calls.map((c: any) => c[0]).sort()).toEqual(["a", "b"]);
    expect(replies.join("\n")).toMatch(/a.*b|b.*a/);
  });

  it("'статус' still shows what the bot is running now, not the disk list", async () => {
    const { d, reg, replies } = await deps();
    await reg.upsert({ name: "a", cwd: "E:\\a", origin: "bot", status: "working", queue: [], tgMessageIds: [], updatedAt: 1 });
    const listDiskSessions = vi.fn(async () => disk);
    await act({ to: "intent", intent: { intent: "status" } }, inb("x"), { ...d, listDiskSessions });
    expect(listDiskSessions).not.toHaveBeenCalled();
    expect(replies.join("\n")).toContain("a");
  });
});

describe("chat mode delivery", () => {
  it("a transcribed voice message and a photo reach the current session", async () => {
    const { d, mgr, reg } = await deps();
    await reg.upsert({ name: "x", sessionId: "s", cwd: "E:\\x", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "session", session: "x" }, { text: "давай без root", images: [], fromVoice: true }, d);
    await act({ to: "session", session: "x" }, { text: "что тут?", images: ["E:\\p.jpg"], fromVoice: false }, d);
    expect((mgr.send as any).mock.calls[0].slice(0, 3)).toEqual(["x", "давай без root", []]);
    expect((mgr.send as any).mock.calls[1].slice(0, 3)).toEqual(["x", "что тут?", ["E:\\p.jpg"]]);
  });

  it("«открой X» and «запусти новую…» in the menu make that session current", async () => {
    const { d, replies } = await deps({ start: vi.fn(async () => "orion") as any });
    const setCurrent = vi.fn(async () => {});
    await act({ to: "intent", intent: { intent: "open", session: "Atlas info.md", text: "посмотри" }, found: { sessionId: "old", summary: "Atlas info.md", cwd: "C:\\Users\\owner", lastModified: 1 } }, inb("посмотри"), { ...d, setCurrent });
    await act({ to: "intent", intent: { intent: "new", cwd: "E:\\orion", text: "тесты" } }, inb("x"), { ...d, setCurrent });
    expect(setCurrent.mock.calls.map((c: any) => c[0])).toEqual(["Atlas info.md", "orion"]);
    expect(replies.join("\n")).toContain("💬 Теперь ты в «Atlas info.md»");
  });

  it("closing the session you are in takes you back to the bot menu (messages must not reopen it)", async () => {
    const { d, reg } = await deps();
    await reg.upsert({ name: "x", sessionId: "s", cwd: "E:\\x", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    const setCurrent = vi.fn(async () => {});
    await act({ to: "intent", intent: { intent: "stop", session: "x" } }, inb("закрой x"), { ...d, current: () => "x", setCurrent });
    expect(setCurrent).toHaveBeenCalledWith(undefined);
  });

  it("a reply to another session's message while in X goes to that session, with a note", async () => {
    const { d, mgr, reg, replies } = await deps();
    await reg.upsert({ name: "y", sessionId: "s", cwd: "E:\\y", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "message", session: "y" }, inb("ещё вот это"), { ...d, current: () => "x" });
    expect((mgr.send as any).mock.calls[0][0]).toBe("y");
    expect(replies.join("\n")).toContain("→ в «y» (ты в «x»)");
  });
});

describe("act", () => {
  it("answer delivers the text to the broker", async () => {
    const { d, broker, reg } = await deps();
    await reg.upsert({ name: "a", cwd: "E:\\a", origin: "bot", status: "waiting", queue: [], tgMessageIds: [], updatedAt: 1 });
    const p = broker.open("a", { id: "1", kind: "permission", toolName: "Bash", summary: "x", dedupeKey: "k" }, async () => [1]);
    await vi.waitFor(() => expect(reg.get("a")?.pending).toBeDefined());
    await act({ to: "answer", session: "a" }, inb("да"), d);
    await expect(p).resolves.toBe("да");
  });

  it("answer with nothing pending falls back to sending a message", async () => {
    const { d, mgr } = await deps();
    await act({ to: "answer", session: "a" }, inb("ещё X"), d);
    expect(mgr.send).toHaveBeenCalledWith("a", "ещё X", [], undefined, false);
  });

  it("never resumes a terminal session through the SDK — queues the message for its Stop hook", async () => {
    const { d, mgr, reg, replies } = await deps();
    await reg.upsert({ name: "atlas", sessionId: "s", cwd: "E:\\a", origin: "terminal", status: "working", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "message", session: "atlas" }, inb("ещё сделай X"), d);
    expect(mgr.send).not.toHaveBeenCalled();
    expect(reg.get("atlas")?.queue).toEqual(["ещё сделай X"]);
    expect(replies.join("\n")).toMatch(/терминал/);
  });

  it("a photo for a terminal session is queued as its file path (the window is on this PC and can open it)", async () => {
    const { d, reg } = await deps();
    await reg.upsert({ name: "t", sessionId: "s", cwd: "E:\\a", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "session", session: "t" }, { ...inb(""), images: ["E:\\bot\\inbox\\1.jpg", "data\\inbox\\2.jpg"] }, d);
    // seen live 30.11: the download path was relative to the bot's folder, useless to a window elsewhere
    expect(reg.get("t")?.queue).toEqual([`[фото из Telegram: E:\\bot\\inbox\\1.jpg]\n[фото из Telegram: ${resolve("data\\inbox\\2.jpg")}]`]);
  });

  it("a terminal session open in a cg window: the message (and photo paths) goes straight into the window, nothing queued", async () => {
    const { d, reg, mgr, replies } = await deps();
    const channels = new Channels();
    const polled = channels.poll({ sid: "s", pid: 1, cwd: "E:\\a" }, 5_000);
    const marked: string[] = [];
    d.channels = channels;
    d.markTg = async (sid) => void marked.push(sid);
    await reg.upsert({ name: "t", sessionId: "s", cwd: "E:\\a", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "session", session: "t" }, { ...inb("глянь"), images: ["E:\\bot\\inbox\\1.jpg"] }, d);
    expect(await polled).toEqual([{ text: "глянь", images: ["E:\\bot\\inbox\\1.jpg"] }]);
    expect(reg.get("t")?.queue).toEqual([]);
    expect(mgr.send).not.toHaveBeenCalled();
    expect(marked).toEqual(["s"]); // the turn it starts reports back to Telegram even if Claude forgets the reply tool
    expect(replies).toEqual([]); // no «queued» noise: the answer itself comes back
    expect(channels.silent(0)).toEqual(["s"]); // watched: if the window never shows life, the owner is told
  });

  it("a terminal window without the channel: queued as before, and the owner is told how to make it instant", async () => {
    const { d, reg, replies } = await deps();
    d.channels = new Channels();
    await reg.upsert({ name: "t", sessionId: "s", cwd: "E:\\a", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "session", session: "t" }, inb("ещё"), d);
    expect(reg.get("t")?.queue).toEqual(["ещё"]);
    expect(replies.join("\n")).toMatch(/cg/);
  });

  it("seen live 12:28: no window has the terminal session open → the bot takes it (asked by orphan), no «queued» note", async () => {
    const { d, reg, replies } = await deps();
    const asked: string[] = [];
    d.orphan = async (sid) => (asked.push(sid), true);
    await reg.upsert({ name: "t", sessionId: "s", cwd: "E:\\a", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "session", session: "t" }, inb("ещё"), d);
    expect(asked).toEqual(["s"]);
    expect(reg.get("t")?.queue).toEqual(["ещё"]); // queued first: the takeover sends what waited
    expect(replies.join("\n")).not.toMatch(/записал/);
  });

  it("its window is open (orphan says no): queued with the note, as before", async () => {
    const { d, reg, replies } = await deps();
    d.orphan = async () => false;
    await reg.upsert({ name: "t", sessionId: "s", cwd: "E:\\a", origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1 });
    await act({ to: "session", session: "t" }, inb("ещё"), d);
    expect(replies.join("\n")).toMatch(/записал/);
  });

  it("'принудительно' forces a resume past the changed-outside guard", async () => {
    const { d, mgr } = await deps();
    await act({ to: "message", session: "a" }, inb("продолжи a принудительно"), d);
    expect(mgr.send).toHaveBeenCalledWith("a", "продолжи a принудительно", [], undefined, true);
  });

  it("'всё равно' or 'принудительно' inside an ordinary task does NOT lift the guard", async () => {
    for (const t of ["мне всё равно какой цвет, сделай кнопку", "принудительно обнови кэш и пересобери", "сделай как хочешь, все равно", "обнови кэш принудительно", "перезапиши файл принудительно", "продолжи рефакторинг auth, мне всё равно какой цвет у кнопки", "продолжи a: если что-то упадёт принудительно перезапусти тесты"]) {
      const { d, mgr } = await deps();
      await act({ to: "message", session: "a" }, inb(t), d);
      expect(mgr.send).toHaveBeenCalledWith("a", t, [], undefined, false);
    }
  });

  it("the explicit «продолжи … принудительно» forms do lift the guard", async () => {
    for (const t of ["продолжи a принудительно", "продолжи a принудительно, пожалуйста", "принудительно продолжи a", "продолжай a принудительно!", "продолжи a всё равно", "всё равно продолжи a", "продолжи a все равно"]) {
      const { d, mgr } = await deps();
      await act({ to: "message", session: "a" }, inb(t), d);
      expect(mgr.send).toHaveBeenCalledWith("a", t, [], undefined, true);
    }
  });

  it("tells the user when a message was queued", async () => {
    const { d, replies } = await deps({ send: vi.fn(async () => "queued" as const) });
    await act({ to: "message", session: "a" }, inb("ещё X"), d);
    expect(replies.join("\n")).toMatch(/передам после текущего шага/);
  });

  it("stale reply tells the owner what is actually pending and answers nothing", async () => {
    const { d, broker, reg, replies } = await deps();
    await reg.upsert({ name: "a", cwd: "E:\\a", origin: "bot", status: "waiting", queue: [], tgMessageIds: [], updatedAt: 1 });
    const p = broker.open("a", { id: "1", kind: "permission", toolName: "Bash", summary: "Bash: rm -rf build", dedupeKey: "k" }, async () => [1]);
    await vi.waitFor(() => expect(reg.get("a")?.pending).toBeDefined());
    await act({ to: "stale", session: "a" }, inb("да"), d);
    expect(replies[0]).toContain("rm -rf build");
    expect(broker.hasPending("a")).toBe(true);
    broker.answer("a", "нет");
    await p;
  });

  it("clarify lists the candidates", async () => {
    const { d, replies } = await deps();
    await act({ to: "clarify", candidates: ["atlas", "Новый скил"] }, inb("да"), d);
    expect(replies[0]).toContain("atlas");
    expect(replies[0]).toContain("Новый скил");
  });

  it("new session without a folder asks for one instead of guessing", async () => {
    const { d, mgr, replies } = await deps();
    await act({ to: "intent", intent: { intent: "new", text: "сделай X" } }, inb("запусти новую: сделай X"), d);
    expect(mgr.start).not.toHaveBeenCalled();
    expect(replies[0]).toMatch(/папк/i);
  });

  it("a new project from the phone: the folder does not exist yet — it is created, then Claude starts there with the idea", async () => {
    const { d, mgr, replies } = await deps();
    (d.exists as any).mockResolvedValue(false);
    const made: string[] = [];
    d.mkdir = async (p) => void made.push(p);
    await act({ to: "intent", intent: { intent: "new", cwd: "E:\\идея-магазин", text: "сделай лендинг" } }, inb("x"), d);
    expect(made).toEqual(["E:\\идея-магазин"]);
    expect((mgr.start as any).mock.calls[0].slice(0, 3)).toEqual(["идея-магазин", "E:\\идея-магазин", "сделай лендинг"]);
    expect(replies.join("\n")).toMatch(/Создал папку E:\\идея-магазин/);
  });

  it("a name already running: refused BEFORE any folder is made (no stray folder)", async () => {
    const { d, mgr, replies } = await deps({ isActive: vi.fn(() => true) });
    (d.exists as any).mockResolvedValue(false);
    const made: string[] = [];
    d.mkdir = async (p) => void made.push(p);
    await act({ to: "intent", intent: { intent: "new", cwd: "E:\\busy", text: "x" } }, inb("x"), d);
    expect(made).toEqual([]);
    expect(mgr.start).not.toHaveBeenCalled();
    expect(replies.join("\n")).toMatch(/уже работает/);
  });

  it("a missing folder that is not a full path with a drive (E:\\…) is not created: the owner is asked for one", async () => {
    const { d, mgr, replies } = await deps();
    (d.exists as any).mockResolvedValue(false);
    const made: string[] = [];
    d.mkdir = async (p) => void made.push(p);
    for (const cwd of ["projects\\x", "\\\\server\\share\\x", "E:x", "E:\\a\\..\\..\\b", "E:\\a\\.. \\b", "E:\\a\\. .\\b", "E:\\..."]) {
      await act({ to: "intent", intent: { intent: "new", cwd, text: "x" } }, inb("x"), d);
    }
    expect(made).toEqual([]);
    expect(mgr.start).not.toHaveBeenCalled();
    expect(replies.every((r) => /полный путь/i.test(r))).toBe(true);
  });

  it("new session starts in the folder, named after it, with no forced model (the word опус no longer switches it)", async () => {
    const { d, mgr } = await deps();
    await act({ to: "intent", intent: { intent: "new", cwd: "E:\\orion", text: "прогони тесты" } }, inb("запусти на опусе в E:\\orion: прогони тесты"), d);
    expect(mgr.start).toHaveBeenCalledWith("orion", "E:\\orion", "прогони тесты", [], undefined);
  });

  it("opening a session found on disk registers it and resumes it", async () => {
    const { d, mgr, reg } = await deps();
    await act({ to: "intent", intent: { intent: "open", session: "Новый скил", text: "поставь скил X" }, found: { sessionId: "abc", summary: "Новый скил", cwd: "E:\\skills", lastModified: 1 } as any }, inb("открой сессию новый скил и поставь скил X"), d);
    expect(reg.get("Новый скил")).toMatchObject({ sessionId: "abc", cwd: "E:\\skills" });
    // updatedAt 0: the bot never wrote this session, so the "changed outside" guard must apply to it
    expect(reg.get("Новый скил")?.updatedAt).toBe(0);
    expect(mgr.send).toHaveBeenCalledWith("Новый скил", "поставь скил X", [], undefined, false);
  });

  it("reports a refused start (too many sessions) instead of throwing", async () => {
    const { d, replies } = await deps({ start: vi.fn(async () => { throw new Error("Уже работают 3 сессии — максимум 3"); }) });
    await act({ to: "intent", intent: { intent: "new", cwd: "E:\\x", text: "y" } }, inb("y"), d);
    expect(replies[0]).toContain("максимум 3");
  });
});
