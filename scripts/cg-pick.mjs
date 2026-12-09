// The session picker of `cg` (no arguments): recent Claude Code sessions of ALL folders, like the bot's /sessions.
// Pure functions here; scripts/cg.mjs asks the question and starts claude.
import { basename } from "node:path";

const titleOf = (s) => (s.customTitle || s.summary || s.firstPrompt || s.sessionId).replace(/\s+/g, " ").trim().slice(0, 60);
const when = (ms) => new Date(ms).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const folder = (cwd) => (cwd ? basename(cwd.replace(/[\\/]+$/, "")) || cwd : "");

/** One line per session: " 1. title — dd.mm, hh:mm · folder". */
export function listLines(sessions) {
  return sessions.map((s, i) => `${String(i + 1).padStart(2)}. ${titleOf(s)}${s.fromBot ? " (бот)" : ""} — ${when(s.lastModified)}${s.cwd ? ` · ${folder(s.cwd)}` : ""}`);
}

/**
 * What the owner typed → how to start claude. Number → that session in its folder; Enter → a new session here;
 * q → quit. Anything else → undefined (ask again).
 */
export function plan(answer, sessions, here) {
  const a = String(answer).trim().toLowerCase();
  if (a === "") return { cwd: here, args: [] };
  if (a === "q" || a === "й") return { quit: true };
  if (!/^\d{1,3}$/.test(a)) return undefined;
  const s = sessions[Number(a) - 1];
  if (!s) return undefined;
  return { cwd: s.cwd || here, args: ["--resume", s.sessionId] };
}

/**
 * What /resume shows plus the sessions the bot started from Telegram (SDK sessions, which /resume hides), so a
 * session begun on the phone can be continued in a window. Newest first, each once; the bot's are marked.
 */
export function merge(disk, bot, limit) {
  const seen = new Set(disk.map((s) => s.sessionId));
  const extra = bot.filter((s) => !seen.has(s.sessionId)).map((s) => ({ ...s, fromBot: true }));
  return [...disk, ...extra].sort((a, b) => b.lastModified - a.lastModified).slice(0, limit);
}
