import { basename } from "node:path";
import type { LimitInfo } from "./limit.js";
import type { DiskSession } from "./picks.js";

/** One session as the panel shows it: no session id, no full path, no message text. */
export type PanelSession = { n: number; title: string; dir: string; at: number; st?: string; cur?: true };
/** h5 / wk = [percent used, reset ms]; at = when the limit was measured. */
export type PanelLimit = { h5?: [number, number]; wk?: [number, number]; at: number };
export type PanelSnapshot = { v: 1; t: number; s: PanelSession[]; l?: PanelLimit };

const MAX_SESSIONS = 10;
const MAX_TITLE = 60;
const MAX_DIR = 40;
/** Room in the button's URL for the snapshot (base64url characters). */
export const MAX_ENCODED = 3000;
export const MAX_TASK = 3000;

/** The snapshot for the panel's URL, and the session ids behind its numbers (kept by the bot, never sent). */
export function buildSnapshot(
  sessions: DiskSession[],
  o: { now: number; currentId?: string; statusOf?(sessionId: string): string | undefined; limit?: LimitInfo },
): { snap: PanelSnapshot; ids: string[] } {
  const list = sessions.slice(0, MAX_SESSIONS);
  const s = list.map((x, i): PanelSession => {
    const st = o.statusOf?.(x.sessionId);
    return {
      n: i + 1,
      // never titleOf's fallbacks (the first message, the session id): the URL carries no message text and no ids
      title: ((x.customTitle || x.summary || "").replace(/\s+/g, " ").trim() || "(без названия)").slice(0, MAX_TITLE),
      dir: (x.cwd ? basename(x.cwd.replace(/[\\/]+$/, "")) || x.cwd : "").slice(0, MAX_DIR),
      at: x.lastModified,
      ...(st ? { st } : {}),
      ...(o.currentId && x.sessionId === o.currentId ? { cur: true as const } : {}),
    };
  });
  const lim = o.limit;
  const l: PanelLimit | undefined =
    lim && (lim.fiveHour || lim.sevenDay)
      ? {
          ...(lim.fiveHour ? { h5: [Math.round(lim.fiveHour.pct), lim.fiveHour.resetsAt] as [number, number] } : {}),
          ...(lim.sevenDay ? { wk: [Math.round(lim.sevenDay.pct), lim.sevenDay.resetsAt] as [number, number] } : {}),
          at: Number.isFinite(lim.ageMs) ? o.now - lim.ageMs : 0,
        }
      : undefined;
  return { snap: { v: 1, t: o.now, s, ...(l ? { l } : {}) }, ids: list.map((x) => x.sessionId) };
}

/** base64url of the snapshot; sessions are dropped from the end until it fits MAX_ENCODED. */
export function encodeSnapshot(snap: PanelSnapshot): string {
  let s = snap.s;
  for (;;) {
    const enc = Buffer.from(JSON.stringify({ ...snap, s }), "utf8").toString("base64url");
    if (enc.length <= MAX_ENCODED || !s.length) return enc;
    s = s.slice(0, -1);
  }
}

export type PanelAction = { a: "use" | "send" | "later"; n: number; t: string };

/**
 * What the page sent back (via sendData). Strict: anything off is refused, nothing is guessed.
 * `stamp` = the snapshot time of the last panel sent: an older panel still open in the chat is refused,
 * because its numbers may now mean other sessions.
 */
export function parsePanelData(raw: string, count: number, stamp: number | undefined): PanelAction | { error: string } {
  let d: any;
  try {
    d = JSON.parse(raw);
  } catch {
    return { error: "ответ панели не JSON" };
  }
  if (!d || typeof d !== "object" || d.v !== 1) return { error: "не та версия панели — нажми /panel заново" };
  if (stamp === undefined || d.p !== stamp) return { error: "эта панель устарела — открой свежую: /panel" };
  if (d.a !== "use" && d.a !== "send" && d.a !== "later") return { error: "неизвестное действие" };
  if (!Number.isInteger(d.n) || d.n < 1 || d.n > count) return { error: "нет такого номера сессии — нажми /panel заново" };
  const t = typeof d.t === "string" ? d.t.trim() : "";
  if (t.length > MAX_TASK) return { error: "слишком длинная задача" };
  if ((d.a === "send" || d.a === "later") && !t) return { error: "пустой текст задачи" };
  return { a: d.a, n: d.n, t };
}
