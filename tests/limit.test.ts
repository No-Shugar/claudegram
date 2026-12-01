import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exhaustedReset, formatLimit, readLimit } from "../src/limit.js";

const now = new Date(2026, 10, 29, 18, 0).getTime(); // local time, so HH:MM in assertions is stable
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const write = (o: unknown) => {
  const f = join(mkdtempSync(join(tmpdir(), "lim-")), "state.json");
  writeFileSync(f, JSON.stringify(o));
  return f;
};
const state = (five: number, seven: number) => ({
  updated_at: sec(new Date(now - 3 * 60_000)),
  windows: {
    five_hour: { used_percentage: five, resets_at: sec(new Date(2026, 10, 29, 19, 30)) },
    seven_day: { used_percentage: seven, resets_at: sec(new Date(2026, 11, 5, 14, 0)) },
  },
});

describe("limit", () => {
  it("formats both windows with reset times and how old the data is", async () => {
    const l = await readLimit(write(state(13, 2)), now);
    const t = formatLimit(l, now);
    expect(t).toContain("5 ч: 13% (сброс 19:30)");
    expect(t).toContain("неделя: 2% (сброс 05.12 14:00)");
    expect(t).toContain("данные 3 мин назад");
  });

  it("no file → says so and how to get data", async () => {
    expect(formatLimit(await readLimit(join(tmpdir(), "nope-" + Math.random(), "state.json"), now), now)).toMatch(/Нет данных о лимите/);
  });

  it("a window whose reset already passed is ignored", async () => {
    const s = state(100, 2);
    s.windows.five_hour.resets_at = sec(new Date(now - 60_000));
    const l = await readLimit(write(s), now);
    expect(l?.fiveHour).toBeUndefined();
    expect(exhaustedReset(l, now)).toBeUndefined();
  });

  it("exhaustedReset picks the reset of the window that is at 100%", async () => {
    expect(exhaustedReset(await readLimit(write(state(100, 40)), now), now)).toBe(new Date(2026, 10, 29, 19, 30).getTime());
    expect(exhaustedReset(await readLimit(write(state(30, 100)), now), now)).toBe(new Date(2026, 11, 5, 14, 0).getTime());
    expect(exhaustedReset(await readLimit(write(state(13, 2)), now), now)).toBeUndefined();
  });
});
