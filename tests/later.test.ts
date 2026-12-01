import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BotState } from "../src/bot-state.js";
import { makeScheduleLater, runDueLater } from "../src/later.js";
import type { LimitInfo } from "../src/limit.js";

const now = new Date(2026, 10, 29, 18, 0).getTime();
const at = (h: number, m: number, dayShift = 0) => new Date(2026, 10, 29 + dayShift, h, m).getTime();

async function state() {
  const s = new BotState(join(mkdtempSync(join(tmpdir(), "lt-")), "s.json"));
  await s.load();
  return s;
}
const limit = (five: number, seven = 10): LimitInfo => ({ fiveHour: { pct: five, resetsAt: at(19, 30) }, sevenDay: { pct: seven, resetsAt: at(19, 30, 6) }, ageMs: 0 });

describe("/later scheduling", () => {
  it("limit used up → queued for one minute after the reset", async () => {
    const s = await state();
    const reply = await makeScheduleLater({ state: s, limit: async () => limit(100), now: () => now })("Atlas", "доделай");
    expect(reply).toContain("⏰");
    expect(reply).toContain("19:31");
    expect(s.laterItems()).toMatchObject([{ session: "Atlas", text: "доделай", at: at(19, 30) + 60_000 }]);
  });

  it("limit NOT used up → asks instead of waiting hours for nothing; nothing queued", async () => {
    const s = await state();
    const reply = await makeScheduleLater({ state: s, limit: async () => limit(30), now: () => now })("x", "доделай");
    expect(reply).toMatch(/не исчерпан/);
    expect(reply).toContain("30%");
    expect(reply).toContain("/later в");
    expect(s.laterItems()).toEqual([]);
  });

  it("no fresh limit file, but a bot session hit the limit and learned the reset → uses that", async () => {
    const s = await state();
    await s.setLimitReset(at(19, 30));
    const reply = await makeScheduleLater({ state: s, limit: async () => undefined, now: () => now })("x", "доделай");
    expect(reply).toContain("19:31");
    expect(s.laterItems()).toMatchObject([{ at: at(19, 30) + 60_000 }]);
  });

  it("no limit data → asks for a time", async () => {
    const s = await state();
    const reply = await makeScheduleLater({ state: s, limit: async () => undefined, now: () => now })("x", "доделай");
    expect(reply).toMatch(/когда сброс/);
    expect(s.laterItems()).toEqual([]);
  });

  it("«в 19:30 задача» → at today 19:30; a passed time means tomorrow", async () => {
    const s = await state();
    const sched = makeScheduleLater({ state: s, limit: async () => undefined, now: () => now });
    await sched("x", "в 19:30 доделай");
    await sched("x", "в 9:05 утренняя");
    expect(s.laterItems().map((i) => [i.text, i.at])).toEqual([["доделай", at(19, 30)], ["утренняя", at(9, 5, 1)]]);
  });
});

describe("/later delivery", () => {
  it("a due task is sent once and reported; the next tick does nothing", async () => {
    const s = await state();
    await s.addLater({ session: "x", text: "доделай", at: now - 1 });
    const deliver = vi.fn(async () => {});
    const say = vi.fn(async () => {});
    await runDueLater({ state: s, deliver, say, now: () => now });
    await runDueLater({ state: s, deliver, say, now: () => now });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith("x", "доделай");
    expect((say.mock.calls[0] as any)[0]).toContain("▶️ x");
  });

  it("a task that came due while the bot was down fires once after the restart", async () => {
    const f = join(mkdtempSync(join(tmpdir(), "lt-")), "s.json");
    const a = new BotState(f);
    await a.load();
    await a.addLater({ session: "x", text: "t", at: now - 3_600_000 });
    const b = new BotState(f); // the restart
    await b.load();
    const deliver = vi.fn(async () => {});
    await runDueLater({ state: b, deliver, say: vi.fn(async () => {}), now: () => now });
    await runDueLater({ state: b, deliver, say: vi.fn(async () => {}), now: () => now });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("after a crash mid-send the owner is told the task may not have gone out (not lost silently, not resent)", async () => {
    const f = join(mkdtempSync(join(tmpdir(), "lt-")), "s.json");
    const a = new BotState(f);
    await a.load();
    await a.addLater({ session: "x", text: "доделай", at: now - 1 });
    await a.takeDueLater(now); // claimed, then the process died before sending
    const b = new BotState(f);
    await b.load();
    const deliver = vi.fn(async () => {});
    const say = vi.fn(async () => {});
    await runDueLater({ state: b, deliver, say, now: () => now });
    expect(deliver).not.toHaveBeenCalled();
    expect((say.mock.calls[0] as any)[0]).toMatch(/не уверен.*доделай/s);
  });

  it("delivery refused (e.g. the session is busy in the terminal) → the owner is told, no retry", async () => {
    const s = await state();
    await s.addLater({ session: "x", text: "t", at: now - 1 });
    const deliver = vi.fn(async () => { throw new Error("С сессией «x» работали вне бота 2 мин назад"); });
    const say = vi.fn(async () => {});
    await runDueLater({ state: s, deliver, say, now: () => now });
    await runDueLater({ state: s, deliver, say, now: () => now });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((say.mock.calls[0] as any)[0]).toMatch(/не отправил.*работали вне бота/s);
  });
});
