import { basename } from "node:path";
import { act, deliver, ensureRecord, recentSessions, type ActionDeps } from "./actions.js";
import type { LimitInfo } from "./limit.js";
import { buildSnapshot, encodeSnapshot, parsePanelData } from "./panel.js";
import type { BotState } from "./bot-state.js";
import { escapeHtml } from "./format.js";
import { titleOf, type DiskSession, type Picks } from "./picks.js";

export type Command =
  | { cmd: "help" | "status" | "stop" | "stopall" | "limit" | "panel" }
  | { cmd: "sessions"; limit?: number }
  | { cmd: "use"; pick?: number; name?: string; force: boolean } // "/use" alone → back to the bot menu
  | { cmd: "model"; model?: "opus" | "sonnet" }
  | { cmd: "later"; text: string }
  | { cmd: "new"; cwd: string; text?: string }
  | { cmd: "passthrough"; text: string }; // an unknown /x → the current session (e.g. /compact)

export type CommandDeps = ActionDeps & {
  state: BotState;
  picks: Picks;
  /** Minutes since the session was used outside the bot, if within the last 10 min. */
  outsideMinutes?(name: string): Promise<number | undefined>;
  limitText?(): Promise<string>;
  /** Schedules `text` for `session` after the limit resets; returns the reply for the owner. */
  scheduleLater?(session: string, text: string): Promise<string>;
  /** Sessions on disk (what /resume lists), to find one by title for /use <name>. */
  findDisk?(): Promise<DiskSession[]>;
  /** The panel page (PANEL_URL in .env); the snapshot goes after "#d=". */
  panelUrl?: string;
  /** Text plus the one keyboard button that opens the panel (only such a button lets the page send data back). */
  replyPanel?(text: string, url: string): Promise<void>;
  readLimit?(): Promise<LimitInfo | undefined>;
};

/** The `/` menu Telegram shows (setMyCommands). */
export const COMMAND_MENU: { command: string; description: string }[] = [
  { command: "panel", description: "Панель: сессии, лимит, задача" },
  { command: "sessions", description: "Список сессий (выбрать номером)" },
  { command: "use", description: "/use N — войти в сессию N; /use — выйти в меню" },
  { command: "status", description: "Что сейчас делает бот" },
  { command: "stop", description: "Прервать шаг текущей сессии" },
  { command: "stopall", description: "Прервать все сессии" },
  { command: "limit", description: "Лимит Pro: 5 часов и неделя" },
  { command: "later", description: "/later задача — отправить после сброса лимита" },
  { command: "new", description: "/new E:\\папка: задача — новая сессия" },
  { command: "model", description: "/model opus|sonnet — модель текущей сессии" },
  { command: "help", description: "Все команды" },
];

const HELP = ["Команды:", ...COMMAND_MENU.map((c) => `/${c.command} — ${c.description}`), "", "Когда ты в сессии, всё остальное (текст, голос, фото) уходит прямо в неё."].join("\n");

const KNOWN = new Set(["help", "start", "status", "stop", "stopall", "limit", "panel", "sessions", "use", "model", "later", "new"]);

/** undefined if the text is not a command (does not start with "/"). */
export function parseCommand(text: string): Command | undefined {
  const m = /^\/([A-Za-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return undefined;
  const name = m[1].toLowerCase();
  const rest = (m[2] ?? "").trim();
  if (!KNOWN.has(name)) return { cmd: "passthrough", text: text.trim() };
  switch (name) {
    case "start":
    case "help":
      return { cmd: "help" };
    case "status":
    case "stop":
    case "stopall":
    case "limit":
    case "panel":
      return { cmd: name };
    case "sessions": {
      const n = Number(rest);
      return rest && Number.isInteger(n) && n > 0 ? { cmd: "sessions", limit: Math.min(n, 30) } : { cmd: "sessions" };
    }
    case "use": {
      if (!rest) return { cmd: "use", force: false };
      const force = rest.endsWith("!");
      const body = force ? rest.slice(0, -1).trim() : rest;
      return /^\d{1,2}$/.test(body) ? { cmd: "use", pick: Number(body), force } : { cmd: "use", name: body, force };
    }
    case "model": {
      const v = rest.toLowerCase();
      return { cmd: "model", model: /^(opus|опус)$/.test(v) ? "opus" : /^(sonnet|сонет|соннет)$/.test(v) ? "sonnet" : undefined };
    }
    case "later":
      return { cmd: "later", text: rest };
    case "new": {
      // "E:\x: task" — the task follows the first ": " (a drive's "E:\" has no space after the colon)
      const at = rest.indexOf(": ");
      const cwd = (at >= 0 ? rest.slice(0, at) : rest).trim();
      const task = at >= 0 ? rest.slice(at + 2).trim() : "";
      return task ? { cmd: "new", cwd, text: task } : { cmd: "new", cwd };
    }
  }
  return { cmd: "passthrough", text: text.trim() };
}

/**
 * The command in an inbound message, if it is one for the bot. A photo captioned with a bot command («/stop») is
 * that command; an unknown /x with a photo is just a message (it goes to the session with the picture).
 */
export function commandFor(i: { text: string; images: string[] }): Command | undefined {
  const c = parseCommand(i.text);
  if (!c) return undefined;
  return c.cmd === "passthrough" && i.images.length ? undefined : c;
}

const say = (d: CommandDeps, t: string) => d.reply(escapeHtml(t));

async function enter(d: CommandDeps, name: string, force: boolean, again: string): Promise<void> {
  const rec = d.reg.get(name);
  if (!rec) return void (await say(d, `Не знаю сессию «${name}». Покажу список: /sessions`));
  // A terminal session's messages are queued for its window (never a second copy): nothing to refuse.
  if (!force && rec.origin !== "terminal") {
    const min = await d.outsideMinutes?.(name);
    if (min !== undefined) {
      return void (await say(d, `⚠️ С «${name}» работали в терминале ${min} мин назад — возможно, она сейчас открыта там. Если там закрыта: ${again}!`));
    }
  }
  // "!" = the owner takes the session over: the outside-change check (transcript time vs updatedAt) starts from now,
  // so the next messages are not refused again; a later terminal write trips it anew.
  if (force) await d.reg.update(name, (r) => ({ ...r, updatedAt: Date.now() }));
  // "!" on a terminal session: the owner says its window is closed — the bot runs it from now on. Messages that were
  // waiting for that window would never arrive: show them back instead of dropping them silently.
  // (If the window is in fact open, its next hook makes the record a terminal one again.)
  if (force && rec.origin === "terminal") {
    const stuck = rec.queue;
    // shown first, cleared after: if Telegram fails here, the messages stay in the queue
    if (stuck.length) {
      await say(d, `📭 Для окна терминала ждали ${stuck.length} сообщ. — не отправлены. Если нужно, пришли заново:\n${stuck.map((t) => `• ${t}`).join("\n")}`);
    }
    await d.reg.update(name, (r) => ({ ...r, origin: "bot", queue: r.queue.slice(stuck.length) }));
  }
  await d.state.setCurrent(name);
  const model = rec.model ?? "как в терминале";
  const terminal = d.reg.get(name)?.origin === "terminal" ? `\nСессия открыта в терминале: сообщения уйдут, когда там закончится шаг; итог пришлю сюда. Окно закрыто? ${again}! — бот заберёт сессию себе.` : "";
  await say(d, `💬 Теперь ты в «${name}» (${rec.cwd}, ${model}). Выйти: /use${terminal}`);
}

export async function runCommand(c: Command, d: CommandDeps): Promise<void> {
  const current = d.state.current();
  const none = { text: "", images: [], fromVoice: false };
  switch (c.cmd) {
    case "help":
      return void (await say(d, HELP));
    case "status":
      return act({ to: "intent", intent: { intent: "status" } }, none, d);
    case "sessions":
      return act({ to: "intent", intent: { intent: "sessions", limit: c.limit } }, none, d);
    case "stopall":
      return act({ to: "intent", intent: { intent: "stopall" } }, none, d);
    case "stop":
      if (!current) return void (await say(d, "Нечего прерывать: ты не в сессии. Все сразу: /stopall"));
      await d.mgr.interrupt(current);
      return void (await say(d, `⏸ ${current}: прервал текущий шаг.`));
    case "limit":
      return void (await say(d, d.limitText ? await d.limitText() : "Лимит пока недоступен."));
    case "panel":
      return openPanel(d);
    case "use": {
      if (c.pick === undefined && !c.name) {
        await d.state.setCurrent(undefined);
        return void (await say(d, `🏠 ${current ? `Вышел из «${current}». ` : ""}Ты в меню бота: пиши, что открыть или запустить (/sessions — список).`));
      }
      if (c.name) {
        let name = d.reg.get(c.name)?.name;
        if (!name && d.findDisk) {
          // not known to the bot yet: a session on disk with exactly this title (several → list them numbered)
          const same = (await d.findDisk()).filter((s) => titleOf(s).toLowerCase() === c.name!.trim().toLowerCase());
          if (same.length > 1) return act({ to: "clarify", candidates: same.map(titleOf), disk: same, intent: { intent: "open" } }, none, d);
          if (same.length === 1) name = await ensureRecord(d, same[0], titleOf(same[0]));
        }
        return enter(d, name ?? c.name, c.force, `/use ${c.name}`);
      }
      const s = d.picks.get(c.pick!);
      if (!s) return void (await say(d, "Нет такого номера в последнем списке. Покажу заново: /sessions"));
      const name = await ensureRecord(d, s, s.customTitle || s.summary || s.sessionId);
      return enter(d, name, c.force, `/use ${c.pick}`);
    }
    case "model": {
      if (!current) return void (await say(d, "Сначала выбери сессию: /sessions"));
      if (!c.model) return void (await say(d, "Какая модель: /model opus или /model sonnet"));
      await d.reg.update(current, (r) => ({ ...r, model: c.model }));
      return void (await say(d, `🧠 ${current}: дальше на ${c.model}.`));
    }
    case "later": {
      if (!current) return void (await say(d, "Сначала выбери сессию: /sessions, потом /later задача"));
      if (!c.text) return void (await say(d, "Что отправить? Например: /later доделай то, на чём остановились"));
      return void (await say(d, d.scheduleLater ? await d.scheduleLater(current, c.text) : "Отложенные задачи пока недоступны."));
    }
    case "new": {
      if (!c.cwd) return void (await say(d, "В какой папке? Например: /new E:\\проект: что сделать"));
      if (!(await d.exists(c.cwd))) return void (await say(d, `Папка не найдена: ${c.cwd}`));
      const base = basename(c.cwd.replace(/[\\/]+$/, "")) || c.cwd;
      const used = await d.mgr.start(base, c.cwd, c.text || "Осмотрись в проекте и коротко скажи, что видишь.", []);
      await d.state.setCurrent(used);
      return void (await say(d, `▶️ ${used}: запустил новую сессию. 💬 Теперь ты в ней. Выйти: /use`));
    }
    case "passthrough": {
      if (!current) return void (await say(d, "Сначала выбери сессию: /sessions"));
      return deliver(d, current, c.text, []);
    }
  }
}

/** /panel: the snapshot goes into the button's URL; the numbers' sessions are remembered here, never sent. */
async function openPanel(d: CommandDeps): Promise<void> {
  if (!d.panelUrl || !d.replyPanel) return void (await say(d, "Панель не настроена (нужен PANEL_URL в .env)."));
  const sessions = await recentSessions(d, { limit: 10 });
  const current = d.state.current();
  const now = Date.now();
  const { snap, ids } = buildSnapshot(sessions, {
    now,
    currentId: current ? d.reg.get(current)?.sessionId : undefined,
    statusOf: (id) => d.reg.all().find((r) => r.sessionId === id)?.status,
    limit: await d.readLimit?.().catch(() => undefined),
  });
  const enc = encodeSnapshot(snap);
  // the encoder may have dropped sessions from the end to fit: remember only those that were sent
  const sent = (JSON.parse(Buffer.from(enc, "base64url").toString("utf8")) as typeof snap).s.length;
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  await d.state.setPanelEntries(ids.slice(0, sent).map((id) => ({ id, title: titleOf(byId.get(id)!), cwd: byId.get(id)!.cwd })), snap.t);
  await d.replyPanel("📱 Панель — кнопка внизу. Данные на момент этого сообщения; обновить: /panel", `${d.panelUrl}#d=${enc}`);
}

/** What the panel sent back (web_app_data, already checked to be from the owner). Never throws. */
export async function runPanel(raw: string, d: CommandDeps): Promise<void> {
  const entries = d.state.panelEntries();
  const p = parsePanelData(raw, entries.length, d.state.panelStamp());
  if ("error" in p) return void (await say(d, `⚠️ Панель: ${p.error}.`));
  const e = entries[p.n - 1];
  try {
    const name = await ensureRecord(d, { sessionId: e.id, summary: e.title, cwd: e.cwd, lastModified: 0 }, e.title);
    await runCommand({ cmd: "use", name, force: false }, d);
    if (d.state.current() !== name) return; // entry refused (used in a terminal minutes ago): nothing is sent
    if (p.a === "send") await deliver(d, name, p.t, []);
    if (p.a === "later") await runCommand({ cmd: "later", text: p.t }, d);
  } catch (err) {
    await say(d, `⚠️ ${(err as Error).message}`);
  }
}
