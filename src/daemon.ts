import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { startBridge } from "./bridge.js";
import { Channels } from "./channels.js";
import { getSessionInfo, listSessions, query, renameSession } from "@anthropic-ai/claude-agent-sdk";
import { act, deliver, type ActionDeps } from "./actions.js";
import { makeScheduleLater, startLaterTimer } from "./later.js";
import { Broker } from "./broker.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { escapeHtml, formatOutgoing, type Outgoing } from "./format.js";
import { makeLlm } from "./llm.js";
import { maskSecrets } from "./mask.js";
import { AlreadyRunning, EXIT_ALREADY_RUNNING, EXIT_CONFIG, LOCK_PORT, notifyStartupFailure, takeLock } from "./lifecycle.js";
import { BotState } from "./bot-state.js";
import { COMMAND_MENU, commandFor, enterById, keepWindow, runCommand, runPanel, type CommandDeps } from "./commands.js";
import { adoptIfClosed, takeOver, winProcs } from "./takeover.js";
import { formatLimit, readLimit } from "./limit.js";
import { Picks } from "./picks.js";
import { recoverOnStart } from "./recovery.js";
import { Registry } from "./registry.js";
import { route, type Inbound, type Route } from "./route.js";
import { SessionManager } from "./sessions.js";
import { createBot, type TelegramIO } from "./telegram.js";
import { transcribe, VoiceGate } from "./voice-client.js";
import { Cards } from "./widget.js";

const LOG_DIR = "logs";

export function log(...parts: unknown[]): void {
  const line = `${new Date().toISOString()} ${parts.map((p) => (p instanceof Error ? p.stack ?? p.message : typeof p === "string" ? p : JSON.stringify(p))).join(" ")}`;
  const safe = maskSecrets(line);
  console.log(safe);
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, "daemon.log"), safe + "\n");
  } catch {
    // logging must never crash the daemon
  }
}

/** Where the last startup-failure notice is remembered (works even when the config did not load). */
const startupState = (): string | undefined => {
  const dir = process.env.DATA_DIR?.trim() || "data";
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return undefined; // an unusable DATA_DIR must not stop the notice itself (it may be what is wrong)
  }
  return join(dir, "startup-failure.json");
};

export async function main(): Promise<void> {
  if (existsSync(".env")) process.loadEnvFile(".env");
  let cfg: Config;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      log("CONFIG:", e.message);
      await notifyStartupFailure(process.env, e.message, fetch, startupState()); // the bot runs hidden — say it in Telegram too
      process.exitCode = EXIT_CONFIG; // start.ps1 then retries only every 10 min (a fast restart would not help)
      return;
    }
    throw e;
  }
  let lock: Awaited<ReturnType<typeof takeLock>>;
  try {
    lock = await takeLock(cfg.dataDir, Number(process.env.LOCK_PORT) || LOCK_PORT);
  } catch (e) {
    if (e instanceof AlreadyRunning) { log(e.message); process.exitCode = EXIT_ALREADY_RUNNING; return; }
    // e.g. a stranger holds the lock port: say so; exit 1 so start.ps1 keeps retrying with backoff
    log("LOCK:", e);
    await notifyStartupFailure(process.env, (e as Error).message, fetch, startupState());
    process.exitCode = 1;
    return;
  }
  const release = lock.release;

  const reg = new Registry(join(cfg.dataDir, "registry.json"));
  await reg.load();
  const state = new BotState(join(cfg.dataDir, "bot-state.json"));
  await state.load();
  const broker = new Broker(reg);
  const llm = makeLlm(query);
  let tg!: TelegramIO;

  const picks = new Picks();
  const send = async (m: Outgoing, replyTo?: number): Promise<number[]> => {
    const ids = await tg.send(formatOutgoing(m), replyTo);
    picks.supersede(); // a session spoke after the last list: a bare number now answers it, not the list
    await reg.update(m.project, (r) => ({ ...r, tgMessageIds: [...r.tgMessageIds, ...ids].slice(-50) }));
    return ids;
  };
  const raw = () => tg.bot.api.raw as any;
  const cards = new Cards(
    {
      sendText: async (html) => (await tg.bot.api.sendMessage(cfg.ownerId, maskSecrets(html), { parse_mode: "HTML", disable_notification: true })).message_id,
      editText: async (id, html) => void (await tg.bot.api.editMessageText(cfg.ownerId, id, maskSecrets(html), { parse_mode: "HTML" })),
      sendWidget: async (html, chat_data) => (await raw().sendWidget({ chat_id: cfg.ownerId, html, chat_data, disable_notification: true })).message_id,
      editWidget: async (message_id, chat_data) => void (await raw().editMessageWidgetData({ chat_id: cfg.ownerId, message_id, chat_data })),
    },
    (name, id) => reg.update(name, (r) => ({ ...r, widgetMessageId: id })),
  );
  const mgr = new SessionManager({
    query, renameSession, reg, broker, llm, max: cfg.maxSessions, getSessionInfo, state, permissionMode: cfg.permissionMode,
    ev: {
      send,
      status: (name, lastAction) => {
        log("status", name, lastAction);
        const r = reg.get(name);
        if (r) void cards.update(r, lastAction);
      },
    },
  });

  // windows started with `cg`: the owner's messages go straight into them
  const SILENT_MS = 5 * 60_000;
  const channels = new Channels();
  const deps: ActionDeps = {
    reg, broker, mgr, channels,
    markTg: (sid) => state.markTgTurn(sid),
    replyButtons: async (text, rows) => void (await tg.sendButtons(text, rows)),
    reply: (text, replyTo) => tg.send([text], replyTo),
    exists: (p) => access(p).then(() => true, () => false),
    mkdir: (p) => mkdir(p, { recursive: true }).then(() => undefined),
    listDiskSessions: (o) => listSessions({ dir: o.dir, limit: o.limit, includeProgrammatic: o.programmatic }),
    picks,
    current: () => state.current(),
    setCurrent: (name) => state.setCurrent(name),
  };
  // what /resume lists: the bot's own sessions are found in the registry; SDK helpers must not match titles
  const findSessions = (_q: string) => listSessions({ limit: 300, includeProgrammatic: false });

  const routeAndAct = async (i: Inbound) => {
    const r = await route(i, reg, llm, findSessions, picks, state.current());
    // what the message was understood as — never its text (it may hold secrets)
    const kind = r.to === "intent" ? `intent=${r.intent.intent}${r.found ? " (from disk)" : ""}` : "";
    const target = "session" in r ? r.session : r.to === "intent" ? (r.intent.session ?? r.intent.cwd ?? "") : "";
    log("route", r.to, kind, target ? `session=${target}` : "", i.fromVoice ? "(voice)" : "");
    await actOrEnter(r, i);
  };
  // «1» right after a list = /use 1 (enter it, send nothing)
  const actOrEnter = (r: Route, i: Inbound) => (r.to === "enter" ? runCommand({ cmd: "use", pick: r.pick, force: false }, cmdDeps) : act(r, i, deps));
  const voice = new VoiceGate({
    transcribe: (path) =>
      transcribe(cfg.voiceUrl, path, reg.all().map((r) => r.name).join(", ")).catch((e) => {
        log("transcribe error", e);
        throw e;
      }),
    reply: deps.reply,
    route: (i) => route(i, reg, llm, findSessions, picks, state.current()),
    act: (r, i) => actOrEnter(r, i),
    reg, llm,
  });

  const procs = winProcs();
  const cmdDeps: CommandDeps = {
    ...deps, state, picks,
    outsideMinutes: (name) => mgr.changedOutsideMinutes(name),
    findDisk: () => listSessions({ limit: 300, includeProgrammatic: false }),
    findSessionById: (id) => getSessionInfo(id),
    limitText: async () => formatLimit(await readLimit()),
    readLimit: () => readLimit(),
    panelUrl: cfg.panelUrl,
    replyPanel: (text, url) => tg.sendPanelButton(text, url),
    scheduleLater: makeScheduleLater({ state, limit: () => readLimit() }),
    procs,
  };
  // a terminal session with no window open: the bot takes it (see adoptIfClosed); "window" = keep waiting for it
  deps.orphan = async (sid) => {
    const r = await adoptIfClosed({ ...cmdDeps, procs }, sid);
    log("orphan", sid.slice(0, 8), r);
    return r !== "window";
  };
  const onInbound = async (i: Inbound) => {
    // A command is for the bot, never for a session (an unknown /x is passed on by runCommand itself).
    const c = commandFor(i); // a photo captioned «/stop» is a command too
    if (c) {
      log("command", c.cmd);
      // a command's reply comes after the list: a later bare number is no longer «right after» it
      // (/sessions shows a new list and marks it again)
      picks.takeLast();
      return runCommand(c, cmdDeps);
    }
    if (await voice.interceptText(i)) return;
    await routeAndAct(i);
  };

  tg = createBot(cfg, {
    onInbound: (i) => onInbound(i).catch((e) => { log("inbound error", e); return deps.reply(escapeHtml(`⚠️ ${(e as Error).message}`)).then(() => undefined); }),
    onPanel: (data) => {
      log("panel data", `${data.length} chars`); // never the text: it may hold the task
      picks.takeLast();
      return runPanel(data, cmdDeps);
    },
    onButton: async (data) => {
      picks.takeLast();
      const fail = (e: unknown) => { void deps.reply(escapeHtml(`⚠️ ${(e as Error).message}`)); return "error"; };
      // close the session's plain window on the PC and take the session (the owner tapped it)
      if (data.startsWith("k:")) return void log("button k", data.slice(2, 10), await takeOver({ ...cmdDeps, procs }, data.slice(2)).catch(fail));
      if (data.startsWith("w:")) return void (await keepWindow(cmdDeps, data.slice(2)).catch(fail), log("button w", data.slice(2, 10)));
      if (!data.startsWith("s:")) return void log("button", data.split(":")[0]);
      // a session id prefix and where it was found — enough to trace a failed tap, never a title
      const where = await enterById(cmdDeps, data.slice(2)).catch((e) => { void deps.reply(escapeHtml(`⚠️ ${(e as Error).message}`)); return "error"; });
      log("button s", data.slice(2, 10), where);
    },
    onVoice: async (fileId, replyTo) => {
      try {
        const path = await tg.downloadFile(fileId, join(cfg.dataDir, "inbox"), ".ogg");
        await voice.onVoice(path, replyTo);
      } catch (e) {
        log("voice error", e);
        await deps.reply(escapeHtml(`⚠️ голос не распознан (${(e as Error).message}) — напиши текстом.`));
      }
    },
  });
  tg.bot.catch((err) => log("bot error", err.error));

  const shutdown = () => {
    log("shutdown");
    broker.cancelAll("бот остановлен", "shutdown");
    void release(); // removes the crash marker synchronously, then frees the lock port
    void tg.bot.stop().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await tg.bot.init();
  // the "/" menu in Telegram, with descriptions
  await tg.bot.api.setMyCommands(COMMAND_MENU).catch((e) => log("setMyCommands failed", e));
  // Terminal bridge: the hooks read this secret; a fresh one each start.
  const secretFile = join(homedir(), ".claude", "tg-bridge.secret");
  writeFileSync(secretFile, cfg.bridgeSecret, { mode: 0o600 });
  await startBridge(cfg.bridgePort, cfg.bridgeSecret, {
    reg, broker, llm, send, state,
    edit: (id, html) => tg.edit(id, html),
    log,
    botRunning: (name) => mgr.isActive(name),
    channels,
  });
  // a cg window that closed with messages still waiting for it: say so, never drop them silently
  setInterval(() => {
    // a cg window took a message but showed no sign of life for 5 min (e.g. its channel prompt was never confirmed)
    for (const sid of channels.silent(SILENT_MS)) {
      const name = reg.all().find((r) => r.sessionId === sid)?.name ?? "окно";
      log("channel silent", name);
      void deps.reply(escapeHtml(`🤔 Окно «${name}» молчит 5 мин после твоего сообщения. Если там висит вопрос про канал («local development») — подтверди его и пришли сообщение заново. Если Claude просто долго работает — ответ придёт.`)).catch(() => undefined);
    }
    for (const lost of channels.sweep()) {
      const name = reg.all().find((r) => r.sessionId === lost.sid)?.name ?? "окно";
      const list = lost.messages.map((m) => `• ${m.text}${m.images.length ? ` (+${m.images.length} фото)` : ""}`).join("\n");
      void deps.reply(escapeHtml(`📭 Окно «${name}» закрылось — не доставлено ${lost.messages.length} сообщ. Пришли заново, когда откроешь:\n${list}`)).catch(() => undefined);
    }
  }, 30_000).unref();
  log("bridge on 127.0.0.1:" + cfg.bridgePort);
  log("started as @" + tg.bot.botInfo.username);
  const recovered = await recoverOnStart(reg);
  // /later: overdue tasks go out once right after a restart, then the queue is checked every minute
  startLaterTimer({ state, deliver: (s, t) => deliver(deps, s, t, []), say: (t) => deps.reply(escapeHtml(t)).then(() => undefined) });
  const crashNote = lock.crashedBefore
    ? "⚠️ Бот перезапустился после сбоя (подробности в logs\\daemon.log).\n"
    : lock.plannedRestart ? "🔄 Бот перезапущен (обновление).\n" : "";
  await deps.reply(escapeHtml(crashNote + (recovered ?? "🟢 Бот запущен.")));

  // A crash must not mean silence: tell the owner, then exit; scripts/start.ps1 restarts the daemon.
  const fatal = (kind: string) => (err: unknown) => {
    log(kind, err);
    void deps
      .reply(escapeHtml(`⚠️ Сбой бота (${kind}): ${String((err as Error)?.message ?? err).split("\n")[0]}. Перезапускаюсь.`))
      .catch(() => undefined)
      .finally(() => process.exit(1));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("uncaughtException", fatal("uncaughtException"));
  process.on("unhandledRejection", fatal("unhandledRejection"));
  await tg.bot.start({ allowed_updates: ["message", "callback_query"], drop_pending_updates: false });
}

if (process.argv[1] && /daemon\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => { log("fatal", e); process.exit(1); });
}
