import { describe, expect, it } from "vitest";
// @ts-expect-error — a plain .mjs script module, no types
import { listLines, merge, plan } from "../scripts/cg-pick.mjs";

const S = [
  { sessionId: "a1", customTitle: "Telegram-бот для связи вне ПК", lastModified: Date.parse("2026-12-02T06:40:00Z"), cwd: "C:\\Users\\owner" },
  { sessionId: "b2", summary: "атлас", lastModified: Date.parse("2026-12-01T10:00:00Z"), cwd: "E:\\atlas" },
  { sessionId: "c3", firstPrompt: "сделай   скил\nпожалуйста", lastModified: Date.parse("2026-11-30T09:00:00Z") },
];

describe("cg session picker", () => {
  it("lists sessions of all folders, numbered, with date and folder", () => {
    const lines: string[] = listLines(S);
    expect(lines[0]).toMatch(/^ 1\. Telegram-бот для связи вне ПК — 02\.12.* · owner$/);
    expect(lines[1]).toMatch(/^ 2\. атлас — .* · atlas$/);
    expect(lines[2]).toMatch(/^ 3\. сделай скил пожалуйста — /);
  });

  it("a number opens that session in its own folder; claude's other arguments are not added", () => {
    expect(plan("2", S, "D:\\here")).toEqual({ cwd: "E:\\atlas", args: ["--resume", "b2"] });
  });

  it("a session without a known folder opens from the current one", () => {
    expect(plan("3", S, "D:\\here")).toEqual({ cwd: "D:\\here", args: ["--resume", "c3"] });
  });

  it("Enter (empty) = a new session here; a wrong number asks again (undefined)", () => {
    expect(plan("", S, "D:\\here")).toEqual({ cwd: "D:\\here", args: [] });
    expect(plan("9", S, "D:\\here")).toBeUndefined();
    expect(plan("abc", S, "D:\\here")).toBeUndefined();
  });

  it("sessions the bot started from Telegram are listed too (marked), newest first, no duplicates", () => {
    const disk = [{ sessionId: "t1", summary: "терминал", lastModified: 100 }];
    const bot = [
      { sessionId: "b1", customTitle: "идея-магазин", lastModified: 200, cwd: "E:\\projects\\идея-магазин" },
      { sessionId: "t1", summary: "терминал", lastModified: 100 },
    ];
    const all = merge(disk, bot, 15);
    expect(all.map((s: any) => s.sessionId)).toEqual(["b1", "t1"]);
    expect(listLines(all)[0]).toMatch(/идея-магазин \(бот\)/);
    expect(listLines(all)[1]).not.toMatch(/\(бот\)/);
  });

  it("q = quit without starting claude", () => {
    expect(plan("q", S, "D:\\here")).toEqual({ quit: true });
  });
});
