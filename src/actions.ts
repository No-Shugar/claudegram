import { basename, resolve } from "node:path";
import type { Broker } from "./broker.js";
import type { Channels } from "./channels.js";
import { escapeHtml } from "./format.js";
import { titleOf, type DiskSession, type Picks } from "./picks.js";
import type { Registry } from "./registry.js";
import type { Inbound, Route } from "./route.js";
import type { ModelChoice, SessionManager } from "./sessions.js";

export type ActionDeps = {
  reg: Registry;
  broker: Broker;
  mgr: Pick<SessionManager, "start" | "send" | "stop" | "interrupt" | "activeCount" | "isActive">;
  /** Plain text to the owner (escaped here). */
  reply(text: string, replyTo?: number): Promise<number[]>;
  exists(path: string): Promise<boolean>;
  /** Create a folder (and its parents): a new project started from the phone. */
  mkdir?(path: string): Promise<void>;
  /** Claude Code sessions on disk (the SDK's listSessions); newest first. */
  /** programmatic: false = exactly what the terminal's /resume lists; true = also SDK sessions (the bot's own, helpers). */
  listDiskSessions?(o: { dir?: string; limit: number; programmatic: boolean }): Promise<DiskSession[]>;
  /** The last numbered list shown, so the owner can answer with a number. */
  picks?: Picks;
  /** The session the owner is in (chat mode), if any. */
  current?(): string | undefined;
  /** Make a session current (entering it from the menu). */
  setCurrent?(name: string | undefined): Promise<void>;
  /** Windows started with `cg`: a message for their session goes straight in. */
  channels?: Pick<Channels, "liveFor" | "push" | "windows" | "current"> & Partial<Pick<Channels, "sent">>;
  /** Remember that this session's next turn was started from Telegram (its end is reported there too). */
  markTg?(sessionId: string): Promise<void>;
  /** Text with inline buttons (rows); a button's data comes back through the bot's onButton. */
  replyButtons?(text: string, rows: { text: string; data: string }[][]): Promise<void>;
  /**
   * A terminal session's message found no cg window: if no window has the session open, take it over (or ask).
   * true = handled (the queued message goes in through the takeover); false = its window is open, keep waiting.
   */
  orphan?(sessionId: string): Promise<boolean>;
};

export type { DiskSession };

/** The bot's own model calls (intent / approval; Haiku at the time) were saved as sessions before persistSession:false. */
const SERVICE_PROMPT = /^(Известные сессии:|Ответ владельца:)/;

/** Same folder whatever the slashes or case: E:/a/ = E:\A. */
const normDir = (p: string) => p.replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
const samePath = (a: string, b: string) => normDir(a) === normDir(b);

/** A session button: short enough to read on a phone (Telegram cuts long button text). */
function buttonLabel(s: DiskSession, i: number, withDir: boolean, window?: { since: number }): string {
  const title = titleOf(s).slice(0, 40);
  const when = new Date(s.lastModified).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const dir = withDir && s.cwd ? ` · ${basename(s.cwd.replace(/[\\/]+$/, "")) || s.cwd}` : "";
  // several cg windows in one folder look alike: when each was opened, and its session id's start
  const win = window ? ` · окно ${new Date(window.since).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })} · ${s.sessionId.slice(0, 4)} 🖥` : "";
  return `${i + 1}. ${title} — ${when}${dir}${win}`;
}

function sessionLine(s: DiskSession, i: number, withDir: boolean): string {
  const title = titleOf(s);
  const when = new Date(s.lastModified).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  return `${i + 1}. ${title} — ${when}${withDir && s.cwd ? ` · ${s.cwd}` : ""}`;
}

const STATUS: Record<string, string> = {
  working: "🟢 работает", waiting: "⏸ ждёт ответа", idle: "✅ свободна", error: "⚠️ ошибка",
  stopped: "⏹ остановлена", limit: "⛔ лимит", interrupted: "⏸ прервана",
};

const HELP =
  "Не понял. Примеры:\n• запусти новую в E:\\проект: что сделать\n• открой сессию «имя» и сделай …\n• статус (что делает бот)\n• последние 5 сессий в C:\\Users\\имя\n• стоп (прервать шаг) / закрой сессию «имя»";


const say = (d: Pick<ActionDeps, "reply">, text: string) => d.reply(escapeHtml(text));

/**
 * The newest sessions: what /resume shows, plus the bot's own sessions (SDK sessions, which /resume hides). Other SDK
 * sessions — the bot's old service calls, the CLI's own helpers — are never listed.
 */
export async function recentSessions(d: Pick<ActionDeps, "reg" | "listDiskSessions">, o: { dir?: string; limit: number }): Promise<DiskSession[]> {
  if (!d.listDiskSessions) return [];
  const { dir, limit } = o;
  const botIds = new Set(d.reg.all().filter((r) => r.origin === "bot" && r.sessionId).map((r) => r.sessionId!));
  const [human, sdk] = await Promise.all([
    d.listDiskSessions({ dir, limit, programmatic: false }),
    botIds.size ? d.listDiskSessions({ dir, limit: limit * 4 + 20, programmatic: true }) : Promise.resolve([]),
  ]);
  const byId = new Map<string, DiskSession>();
  for (const s of [...human, ...sdk.filter((x) => botIds.has(x.sessionId))]) byId.set(s.sessionId, s);
  return [...byId.values()]
    .filter((s) => !SERVICE_PROMPT.test(s.firstPrompt ?? ""))
    .sort((a, b) => b.lastModified - a.lastModified)
    .slice(0, limit);
}

/** The bot's record for a session found on disk: the existing one, or a new one under a name no other session uses. */
export async function ensureRecord(d: Pick<ActionDeps, "reg">, found: DiskSession, title: string): Promise<string> {
  const known = d.reg.all().find((x) => x.sessionId === found.sessionId);
  if (known) return known.name; // the bot already has this session under some name
  let name = title;
  // a title may be shared by several sessions: never hand this one another session's record
  for (let n = 2; d.reg.get(name); n++) name = `${title}-${n}`;
  await d.reg.upsert({
    // updatedAt 0: the bot has never written this session, so the "changed outside the bot" guard applies
    name, sessionId: found.sessionId, cwd: found.cwd ?? "", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 0,
  });
  return name;
}

export async function deliver(d: ActionDeps, session: string, text: string, images: string[], model?: ModelChoice, forceArg = false) {
  const rec = d.reg.get(session);
  if (rec?.origin === "terminal") {
    // photos: the window runs on this PC, so their downloaded paths are enough for it to open them
    const paths = images.map((p) => resolve(p));
    // A window started with `cg`: straight in, Claude answers now (the reply comes back by itself).
    if (rec.sessionId && d.channels?.push(rec.sessionId, { text: text.trim(), images: paths })) {
      await d.markTg?.(rec.sessionId);
      d.channels.sent?.(rec.sessionId); // if the window never shows life, the owner is told
      return;
    }
    // Any other window is owned by its live CLI; the Stop hook picks this up when the turn ends.
    const item = [text.trim(), ...paths.map((p) => `[фото из Telegram: ${p}]`)].filter(Boolean).join("\n");
    await d.reg.update(session, (x) => ({ ...x, queue: [...x.queue, item] }));
    // seen live: the window was closed, yet the message sat in a queue nobody would read
    if (rec.sessionId && (await d.orphan?.(rec.sessionId))) return;
    return void (await say(d, `📝 ${session} (терминал): записал, передам, когда сессия закончит текущий шаг. Чтобы доходило сразу — открой это окно командой cg.`));
  }
  // Only the explicit command the bot itself suggests: «продолжи X принудительно» / «продолжи X всё равно»
  // (the word may also lead: «принудительно продолжи X»). In a task ("обнови кэш принудительно",
  // "мне всё равно какой цвет") it is just a word.
  // The word counts only where the command puts it: first, or last (a trailing «пожалуйста» allowed) —
  // never in the middle of a task text like «продолжи рефакторинг, мне всё равно какой цвет у кнопки».
  const FORCE = "(принудительно|вс[её] равно)";
  const leading = new RegExp(`^\\s*${FORCE}[\\s,]+`, "i");
  const startsWithContinue = /^\s*(продолжи(ть)?|продолжай)(\s|$)/i.test(text.replace(leading, ""));
  const trailing = new RegExp(`(^|[\\s,])${FORCE}[\\s,]*(пожалуйста)?[\\s.!]*$`, "i");
  const force = forceArg || (startsWithContinue && (leading.test(text) || trailing.test(text)));
  const r = await d.mgr.send(session, text, images, model, force);
  if (r === "queued") await say(d, `⏳ ${session}: принял, передам после текущего шага.`);
}

/** A full local path with a drive and no «..»: E:\x, C:\a\b. Only such a folder is created from a message. */
// a drive, then parts none of which is only dots and spaces: Windows trims trailing dots/spaces, so «.. » or «. .»
// could act as «..»
const CREATABLE = {
  test: (p: string) => /^[A-Za-z]:[\\/]/.test(p) && !p.slice(3).split(/[\\/]/).some((part) => /^[. ]*\.[. ]*$/.test(part)),
};

/**
 * The folder for a new session. Missing → created (a new project from the phone), but only for a full path with a
 * drive; anything else → ask for one. True when the folder is there to start in.
 */
export async function ensureFolder(d: Pick<ActionDeps, "exists" | "mkdir" | "reply">, cwd: string): Promise<boolean> {
  if (await d.exists(cwd)) return true;
  if (!CREATABLE.test(cwd) || !d.mkdir) {
    await say(d, `Папки «${cwd}» нет. Напиши полный путь с диском, например E:\\мой-проект — создам её и запущу там Claude.`);
    return false;
  }
  await d.mkdir(cwd);
  await say(d, `📁 Создал папку ${cwd}`);
  return true;
}

/** Carry out a routed owner message. Never throws: failures are reported to the owner. */
export async function act(r: Route, i: Inbound, d: ActionDeps): Promise<void> {
  // connector: the bot picks no model from the text; a session runs on the terminal's default unless /model
  const model: ModelChoice | undefined = undefined;
  try {
    switch (r.to) {
      case "answer":
        if (!d.broker.answer(r.session, i.text)) await deliver(d, r.session, i.text, i.images, model);
        return;
      case "message": {
        const cur = d.current?.();
        if (cur && cur !== r.session) await say(d, `→ в «${r.session}» (ты в «${cur}»)`);
        await deliver(d, r.session, i.text, i.images, model);
        return;
      }
      case "session":
        await deliver(d, r.session, i.text, i.images, model);
        return;
      case "stale": {
        const p = d.reg.get(r.session)?.pending;
        await say(d, `Это ответ на старое сообщение. Сейчас ${r.session} ждёт: ${p?.summary ?? "ответа"}. Ответь reply именно на этот запрос.`);
        return;
      }
      case "clarify":
        if (r.disk?.length) {
          // Same titles cannot be told apart by name: number them (date, folder) and remember the request.
          d.picks?.set(r.disk, r.intent);
          const lines = r.disk.map((s, n) => sessionLine(s, n, true));
          return void (await say(d, ["Таких сессий несколько — ответь номером:", ...lines].join("\n")));
        }
        await say(
          d,
          r.candidates.length
            ? `Это про какую сессию: ${r.candidates.join(" или ")}? Ответь reply на её сообщение или назови имя.`
            : `Не нашёл такую сессию. Известные: ${d.reg.all().map((x) => x.name).join(", ") || "пока нет"}.`,
        );
        return;
      case "intent":
        return await intent(r, i, d, model);
    }
  } catch (e) {
    await say(d, `⚠️ ${(e as Error).message}`);
  }
}

async function intent(r: Extract<Route, { to: "intent" }>, i: Inbound, d: ActionDeps, model?: ModelChoice) {
  const it = r.intent;
  switch (it.intent) {
    case "new": {
      if (!it.cwd) return void (await say(d, "В какой папке запустить? Например: запусти новую в E:\\проект: что сделать"));
      const name = it.session ?? basename(it.cwd.replace(/[\\/]+$/, ""));
      if (d.mgr.isActive(name)) return void (await say(d, `Сессия «${name}» уже работает. Напиши ей напрямую.`));
      // after the name check: a refused start must not leave a stray folder behind
      if (!(await ensureFolder(d, it.cwd))) return;
      const used = await d.mgr.start(name, it.cwd, it.text || "Осмотрись в проекте и коротко скажи, что видишь.", i.images, model);
      await d.setCurrent?.(used);
      return void (await say(d, `▶️ ${used}: запустил новую сессию.${d.setCurrent ? " 💬 Теперь ты в ней. Выйти: /use" : ""}`));
    }
    case "open": {
      // Seen live: "open the session at E:\x" came without a name and crashed. A folder alone → its sessions.
      if (!it.session) {
        if (it.cwd) return intent({ ...r, intent: { intent: "sessions", cwd: it.cwd, limit: it.limit } }, i, d, model);
        return void (await say(d, "Какую сессию открыть? Покажу список: /sessions"));
      }
      const name = r.found ? await ensureRecord(d, r.found, it.session) : it.session;
      if (!d.reg.get(name)?.cwd) return void (await say(d, `У сессии «${name}» не записана папка — не могу её открыть.`));
      await deliver(d, name, it.text || "Продолжай с того места, где остановился.", i.images, model);
      // delivered (the guard did not refuse): the owner is now "in" this session
      if (d.setCurrent) {
        await d.setCurrent(name);
        await say(d, `💬 Теперь ты в «${name}». Всё, что пишешь, идёт туда. Выйти: /use`);
      }
      return;
    }
    case "sessions": {
      if (!d.listDiskSessions) return void (await say(d, "Список сессий с диска недоступен."));
      const limit = it.limit ?? 10;
      const dir = it.cwd;
      const disk = await recentSessions(d, { dir, limit });
      // a fresh cg window has said nothing yet, so it is not on disk: list it anyway, on top
      const fresh: DiskSession[] = (d.channels?.windows() ?? [])
        .filter((w) => !disk.some((s) => s.sessionId === w.sid) && (!dir || samePath(w.cwd, dir)))
        .map((w) => ({ sessionId: w.sid, customTitle: d.reg.all().find((r) => r.sessionId === w.sid)?.name ?? (basename(w.cwd) || w.cwd), lastModified: Date.now(), cwd: w.cwd }));
      const found = [...fresh, ...disk];
      const where = dir ? ` — ${dir}` : " (все папки)";
      if (!found.length) return void (await say(d, `Сессий не нашёл${where}.`));
      d.picks?.set(found); // «открой 2» / «во второй» refers to this list
      const head = `🗂 Последние ${found.length}${where}:`;
      if (d.replyButtons) {
        // a tap enters the session; the button names it by id, so a tap on an older list still opens what it says
        const live = new Map((d.channels?.windows() ?? []).map((w) => [w.sid, w]));
        const rows = found.map((s, i) => [{ text: buttonLabel(s, i, !dir, live.get(s.sessionId)), data: `s:${s.sessionId}` }]);
        return void (await d.replyButtons(`${head}\n🖥 — открыта в окне cg: пишешь прямо туда.`, rows));
      }
      return void (await say(d, [head, ...found.map((s, i) => sessionLine(s, i, !dir))].join("\n")));
    }
    case "stopall": {
      const active = d.reg.all().filter((x) => d.mgr.isActive(x.name)).map((x) => x.name);
      if (!active.length) return void (await say(d, "Ничего не работает."));
      for (const n of active) await d.mgr.interrupt(n);
      return void (await say(d, `⏸ Прервал: ${active.join(", ")}.`));
    }
    case "status": {
      const all = d.reg.all();
      if (!all.length) return void (await say(d, "Сессий пока нет."));
      const lines = all.map((x) => `${STATUS[x.status] ?? x.status} — ${x.name}${x.origin === "terminal" ? " (терминал)" : ""}${x.pending ? `: ${x.pending.summary}` : ""}`);
      return void (await say(d, lines.join("\n")));
    }
    case "stop": {
      if (!it.session || !d.reg.get(it.session)) return void (await say(d, "Какую сессию закрыть? Назови имя."));
      await d.mgr.stop(it.session);
      // closing the session you are in: back to the bot menu, or the next message would reopen it
      const wasCurrent = d.current?.()?.toLowerCase() === d.reg.get(it.session)?.name.toLowerCase();
      if (wasCurrent) await d.setCurrent?.(undefined);
      return void (await say(d, `⏹ ${it.session}: закрыта.${wasCurrent ? " 🏠 Ты в меню бота." : ""}`));
    }
    case "interrupt": {
      const target = it.session ?? (d.reg.all().filter((x) => d.mgr.isActive(x.name)).length === 1 ? d.reg.all().find((x) => d.mgr.isActive(x.name))!.name : undefined);
      if (!target) return void (await say(d, "Что прервать? Назови сессию."));
      await d.mgr.interrupt(target);
      return void (await say(d, `⏸ ${target}: прервал текущий шаг. Что дальше?`));
    }
    default:
      return void (await say(d, HELP));
  }
}
