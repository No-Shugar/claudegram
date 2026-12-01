import { describe, expect, it } from "vitest";
import { buildSnapshot, encodeSnapshot, parsePanelData } from "../src/panel.js";

const NOW = 1_800_000_000_000;
const s = (id: string, title: string, cwd = "E:\\proj\\folder-" + id, at = NOW - 60_000) => ({ sessionId: id, summary: title, cwd, lastModified: at });
const decode = (b64: string) => JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));

describe("buildSnapshot", () => {
  it("numbers up to 10 sessions, folder name only, ids kept outside the snapshot", () => {
    const list = Array.from({ length: 12 }, (_, i) => s(`id${i}`, `Сессия ${i}`));
    const { snap, ids } = buildSnapshot(list, { now: NOW });
    expect(snap.s).toHaveLength(10);
    expect(ids).toHaveLength(10);
    expect(snap.s[0]).toMatchObject({ n: 1, title: "Сессия 0", dir: "folder-id0", at: NOW - 60_000 });
    expect(JSON.stringify(snap)).not.toContain("\"id0\""); // no session id
    expect(JSON.stringify(snap)).not.toContain("sessionId");
    expect(JSON.stringify(snap)).not.toContain("E:\\\\proj"); // no full path
    expect(ids[0]).toBe("id0");
  });

  it("marks the current session and the bot's status of a session", () => {
    const { snap } = buildSnapshot([s("a", "A"), s("b", "B")], { now: NOW, currentId: "b", statusOf: (id) => (id === "a" ? "working" : undefined) });
    expect(snap.s[0]).toMatchObject({ st: "working" });
    expect(snap.s[0].cur).toBeUndefined();
    expect(snap.s[1]).toMatchObject({ cur: true });
  });

  it("a session with no title never puts its first message or its id into the URL", () => {
    const { snap } = buildSnapshot([{ sessionId: "abc-123", firstPrompt: "мой секретный запрос", cwd: "E:\\p", lastModified: NOW }], { now: NOW });
    const json = JSON.stringify(snap);
    expect(json).not.toContain("abc-123");
    expect(json).not.toContain("секретный");
    expect(snap.s[0].title).toBe("(без названия)");
  });

  it("cuts long titles to 60 characters and folder names to 40", () => {
    const { snap } = buildSnapshot([s("a", "x".repeat(200), "E:\\" + "y".repeat(100))], { now: NOW });
    expect(snap.s[0].title).toHaveLength(60);
    expect(snap.s[0].dir).toHaveLength(40);
  });

  it("carries the limit as [percent, reset] and when it was measured; no limit data → no field", () => {
    const limit = { fiveHour: { pct: 31.6, resetsAt: NOW + 3600_000 }, sevenDay: { pct: 18, resetsAt: NOW + 86_400_000 }, ageMs: 120_000 };
    const { snap } = buildSnapshot([], { now: NOW, limit });
    expect(snap.l).toEqual({ h5: [32, NOW + 3600_000], wk: [18, NOW + 86_400_000], at: NOW - 120_000 });
    expect(buildSnapshot([], { now: NOW }).snap.l).toBeUndefined();
    expect(buildSnapshot([], { now: NOW, limit: { ageMs: Infinity } }).snap.l).toBeUndefined();
  });
});

describe("encodeSnapshot", () => {
  it("round-trips through base64url", () => {
    const { snap } = buildSnapshot([s("a", "Тест <b>жирный</b>")], { now: NOW });
    const enc = encodeSnapshot(snap);
    expect(enc).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decode(enc)).toEqual(snap);
  });

  it("drops sessions from the end until it fits 3000 characters", () => {
    const list = Array.from({ length: 10 }, (_, i) => s(`id${i}`, "Ж".repeat(60), "E:\\" + "Д".repeat(40)));
    const { snap } = buildSnapshot(list, { now: NOW });
    const enc = encodeSnapshot(snap);
    expect(enc.length).toBeLessThanOrEqual(3000);
    const back = decode(enc);
    expect(back.s.length).toBeLessThan(10);
    expect(back.s[0].n).toBe(1);
  });
});

describe("parsePanelData (data from the page: «a bad client can send arbitrary data»)", () => {
  const P = 1234; // the stamp of the panel the bot sent last (its snapshot time)
  it.each([
    ['{"v":1,"p":1234,"a":"use","n":2}', { a: "use", n: 2, t: "" }],
    ['{"v":1,"p":1234,"a":"send","n":1,"t":"прогони тесты"}', { a: "send", n: 1, t: "прогони тесты" }],
    ['{"v":1,"p":1234,"a":"later","n":3,"t":"доделай"}', { a: "later", n: 3, t: "доделай" }],
  ])("%s", (raw, expected) => {
    expect(parsePanelData(raw, 3, P)).toEqual(expected);
  });

  it("an older panel still open in the chat is refused: its numbers may mean other sessions now", () => {
    const r = parsePanelData('{"v":1,"p":999,"a":"send","n":1,"t":"x"}', 3, P);
    expect("error" in r && r.error).toMatch(/устарел/);
  });

  it.each([
    ["not json", "не JSON"],
    ['{"v":2,"a":"use","n":1}', "версия"],
    ['{"v":1,"a":"rm","n":1}', "действие"],
    ['{"v":1,"a":"use","n":0}', "номер"],
    ['{"v":1,"a":"use","n":4}', "номер"],
    ['{"v":1,"a":"use","n":1.5}', "номер"],
    ['{"v":1,"a":"send","n":1}', "текст"],
    ['{"v":1,"a":"send","n":1,"t":"   "}', "текст"],
    [`{"v":1,"a":"send","n":1,"t":"${"x".repeat(3001)}"}`, "длинн"],
  ])("refuses %s", (raw, why) => {
    const r = parsePanelData(raw.replace('"v":1', '"v":1,"p":1234'), 3, P);
    expect("error" in r && r.error).toMatch(new RegExp(why, "i"));
  });
});

