import { describe, expect, it } from "vitest";
// @ts-expect-error — plain browser ES module, no types
import { ageText, buildPayload, decodeSnap, limitRows, whenText } from "../panel/core.js";

const NOW = new Date(2026, 11, 1, 20, 0).getTime();
const enc = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
const snap = { v: 1, t: NOW - 60_000, s: [{ n: 1, title: "Тест <b>жирный</b>", dir: "proj", at: NOW - 3600_000 }] };

describe("decodeSnap", () => {
  it("reads our d= among Telegram's own hash parameters (seen live: #d=…&tgWebAppVersion=…)", () => {
    const back = decodeSnap(`#d=${enc(snap)}&tgWebAppVersion=9.6&tgWebAppPlatform=tdesktop`);
    expect(back).toEqual(snap);
    expect(back.s[0].title).toBe("Тест <b>жирный</b>"); // a string: the page prints it with textContent
  });

  it.each(["", "#tgWebAppVersion=9.6", "#d=@@@", `#d=${enc({ v: 2, s: [] })}`, `#d=${enc({ v: 1, s: "x" })}`, `#d=${Buffer.from("not json").toString("base64url")}`])(
    "anything else is null: %s",
    (h) => expect(decodeSnap(h)).toBeNull(),
  );
});

describe("texts", () => {
  it("data age: fresh, minutes, stale after 30 min", () => {
    expect(ageText(NOW - 20_000, NOW)).toEqual({ text: "данные только что", stale: false });
    expect(ageText(NOW - 5 * 60_000, NOW)).toEqual({ text: "данные 5 мин назад", stale: false });
    expect(ageText(NOW - 31 * 60_000, NOW).stale).toBe(true);
  });

  it("session time: today → HH:MM, else DD.MM HH:MM", () => {
    expect(whenText(new Date(2026, 11, 1, 9, 5).getTime(), NOW)).toBe("сегодня 09:05");
    expect(whenText(new Date(2026, 10, 30, 19, 51).getTime(), NOW)).toBe("30.11 19:51");
  });

  it("limit rows; no data → empty list (the page says «нет данных»)", () => {
    const l = { h5: [32, new Date(2026, 11, 1, 22, 40).getTime()], wk: [18, new Date(2026, 11, 4, 9, 0).getTime()], at: NOW - 60_000 };
    expect(limitRows(l, NOW)).toEqual([
      { label: "5 часов", pct: 32, reset: "сброс сегодня 22:40" },
      { label: "Неделя", pct: 18, reset: "сброс 04.12 09:00" },
    ]);
    expect(limitRows(undefined, NOW)).toEqual([]);
    expect(limitRows({ h5: [150, NOW + 1], at: 0 }, NOW)[0].pct).toBe(100); // the bar never overflows
  });
});

describe("buildPayload", () => {
  it("what the bot's parser accepts", () => {
    // p = the panel's stamp (its snapshot time): the bot refuses a panel older than the last one it sent
    expect(JSON.parse(buildPayload("send", 2, " прогони тесты ", 77).data)).toEqual({ v: 1, p: 77, a: "send", n: 2, t: "прогони тесты" });
    expect(JSON.parse(buildPayload("use", 1, "", 77).data)).toEqual({ v: 1, p: 77, a: "use", n: 1, t: "" });
  });

  it("send/later need text; too long for Telegram (4096 bytes) is refused before sending", () => {
    expect(buildPayload("send", 1, "  ").error).toMatch(/текст/);
    expect(buildPayload("later", 1, "").error).toMatch(/текст/);
    expect(buildPayload("send", 1, "Ж".repeat(2100)).error).toMatch(/длинн/);
    expect(buildPayload("send", 1, "x".repeat(3001)).error).toMatch(/длинн/); // the bot's own cap (MAX_TASK)
    expect(buildPayload("send", 1, "x".repeat(3000)).data).toBeDefined();
  });
});
