import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Written by the owner's status line every few seconds while a terminal with Claude is open. */
export const USAGE_STATE = join(homedir(), ".claude", "usage-guard", "state.json");

type Window = { pct: number; resetsAt: number }; // resetsAt in ms
export type LimitInfo = { fiveHour?: Window; sevenDay?: Window; ageMs: number };

/** state.json: { updated_at: sec, windows: { five_hour: { used_percentage, resets_at: sec }, seven_day: {…} } }. */
export async function readLimit(file = USAGE_STATE, now = Date.now()): Promise<LimitInfo | undefined> {
  let raw: any;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  const win = (w: any): Window | undefined => {
    if (!w || typeof w.used_percentage !== "number" || typeof w.resets_at !== "number") return undefined;
    const resetsAt = w.resets_at * 1000;
    return resetsAt > now ? { pct: w.used_percentage, resetsAt } : undefined; // a passed reset says nothing about now
  };
  const updated = typeof raw?.updated_at === "number" ? raw.updated_at * 1000 : 0;
  return { fiveHour: win(raw?.windows?.five_hour), sevenDay: win(raw?.windows?.seven_day), ageMs: updated ? Math.max(0, now - updated) : Infinity };
}

const hm = (ms: number) => new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
const dm = (ms: number) => new Date(ms).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });

export function formatLimit(l: LimitInfo | undefined, now = Date.now()): string {
  if (!l || (!l.fiveHour && !l.sevenDay)) return "Нет данных о лимите (они появляются, пока на ПК открыт терминал с Claude).";
  const parts: string[] = [];
  if (l.fiveHour) parts.push(`5 ч: ${Math.round(l.fiveHour.pct)}% (сброс ${hm(l.fiveHour.resetsAt)})`);
  if (l.sevenDay) parts.push(`неделя: ${Math.round(l.sevenDay.pct)}% (сброс ${dm(l.sevenDay.resetsAt)} ${hm(l.sevenDay.resetsAt)})`);
  const age = Number.isFinite(l.ageMs) ? Math.round(l.ageMs / 60_000) : undefined;
  const fresh = age === undefined ? "время данных неизвестно" : age < 1 ? "данные свежие" : `данные ${age} мин назад`;
  return `📊 ${parts.join(" · ")}\n${fresh}`;
}

/** Reset time (ms) of a window that is used up (>= 100%), the later one if both; undefined if none. */
export function exhaustedReset(l: LimitInfo | undefined, now = Date.now()): number | undefined {
  const used = [l?.fiveHour, l?.sevenDay].filter((w): w is Window => !!w && w.pct >= 100 && w.resetsAt > now);
  return used.length ? Math.max(...used.map((w) => w.resetsAt)) : undefined;
}
