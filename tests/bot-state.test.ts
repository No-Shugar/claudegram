import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BotState } from "../src/bot-state.js";

const file = () => join(mkdtempSync(join(tmpdir(), "bs-")), "bot-state.json");

describe("BotState: plain terminal windows", () => {
  it("survives a restart (the window stays open while the bot restarts)", async () => {
    const f = file();
    const a = new BotState(f);
    await a.load();
    await a.seeWindow("s1", 77, 1000, true);
    const b = new BotState(f);
    await b.load();
    expect(b.windowsOf("s1")).toEqual([{ pid: 77, at: 1000, busy: true }]);
  });

  it("the same window on another session (/clear, /resume) drops the old one; busy is kept when not given", async () => {
    const a = new BotState(file());
    await a.load();
    await a.seeWindow("s1", 77, 1000, true);
    await a.seeWindow("s1", 77, 2000);
    expect(a.windowsOf("s1")).toEqual([{ pid: 77, at: 2000, busy: true }]);
    await a.seeWindow("s2", 77, 3000);
    expect(a.windowsOf("s1")).toEqual([]);
    expect(a.windowsOf("s2")).toEqual([{ pid: 77, at: 3000, busy: false }]);
    await a.forgetWindows("s2");
    expect(a.windowsOf("s2")).toEqual([]);
  });

  it("two windows on one session are both remembered (closing one would leave a second copy running)", async () => {
    const a = new BotState(file());
    await a.load();
    await a.seeWindow("s1", 77, 1000);
    await a.seeWindow("s1", 88, 2000, true);
    expect(a.windowsOf("s1").map((w) => w.pid).sort()).toEqual([77, 88]);
  });
});

describe("BotState", () => {
  it("remembers the current session and deferred tasks across a restart", async () => {
    const f = file();
    const a = new BotState(f);
    await a.load();
    await a.setCurrent("Atlas info.md");
    await a.addLater({ session: "Atlas info.md", text: "доделай", at: 1000 });
    const b = new BotState(f);
    await b.load();
    expect(b.current()).toBe("Atlas info.md");
    expect(b.laterItems().map((i) => i.text)).toEqual(["доделай"]);
  });

  it("a due deferred task is taken exactly once, also after a reload", async () => {
    const f = file();
    const a = new BotState(f);
    await a.load();
    await a.addLater({ session: "x", text: "t", at: 1000 });
    await a.addLater({ session: "x", text: "later", at: 5000 });
    expect((await a.takeDueLater(2000)).map((i) => i.text)).toEqual(["t"]);
    expect(await a.takeDueLater(2000)).toEqual([]);
    const b = new BotState(f);
    await b.load();
    expect(await b.takeDueLater(2000)).toEqual([]);
    expect(b.laterItems().map((i) => i.text)).toEqual(["later"]);
  });

  it("a claimed /later task stays on disk until finished; after a crash it comes back as 'unsure', not resent", async () => {
    const f = file();
    const a = new BotState(f);
    await a.load();
    const item = await a.addLater({ session: "x", text: "t", at: 1000 });
    expect((await a.takeDueLater(2000)).map((i) => i.id)).toEqual([item.id]);
    // crash here: never finished
    const b = new BotState(f);
    await b.load();
    expect(await b.takeDueLater(2000)).toEqual([]); // never sent twice
    expect((await b.takeUnfinished()).map((i) => i.text)).toEqual(["t"]); // but not lost silently
    expect(await b.takeUnfinished()).toEqual([]);
  });

  it("a finished /later task is gone", async () => {
    const s = new BotState(file());
    await s.load();
    const item = await s.addLater({ session: "x", text: "t", at: 1000 });
    await s.takeDueLater(2000);
    await s.finishLater(item.id);
    expect(await s.takeUnfinished()).toEqual([]);
    expect(s.laterItems()).toEqual([]);
  });

  it("remembers the reset time a bot session learned from a limit hit", async () => {
    const s = new BotState(file());
    await s.load();
    await s.setLimitReset(5000);
    expect(s.limitReset()).toBe(5000);
  });

  it("knows whether the bot wrote to a session after a terminal window loaded it", async () => {
    const s = new BotState(file());
    await s.load();
    expect(s.staleFor("sid")).toBeUndefined();
    await s.markBotWrote("sid", 100);
    expect(s.staleFor("sid")).toBe(100); // window never seen loading it after the bot wrote
    await s.markTerminalLoaded("sid", 200);
    expect(s.staleFor("sid")).toBeUndefined();
    await s.markBotWrote("sid", 300);
    expect(s.staleFor("sid")).toBe(300);
  });

  it("a corrupt file starts empty and is kept aside as .bad", async () => {
    const f = file();
    writeFileSync(f, "{not json");
    const s = new BotState(f);
    await s.load();
    expect(s.current()).toBeUndefined();
    expect(s.laterItems()).toEqual([]);
    expect(existsSync(f + ".bad")).toBe(true);
  });

  it("setCurrent(undefined) leaves the session (bot menu)", async () => {
    const s = new BotState(file());
    await s.load();
    await s.setCurrent("a");
    await s.setCurrent(undefined);
    expect(s.current()).toBeUndefined();
  });
});
