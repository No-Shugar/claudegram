/**
 * claudegram's Claude Code channel. A terminal window started with `cg` runs this as an MCP server (stdio). It
 * long-polls the bot's localhost bridge for the owner's Telegram messages to this window's session and pushes each
 * one into the live window; Claude answers through the `reply` tool, which the bot sends to Telegram.
 * Never logs message text. Outside a Claude Code window (no session id) it stays idle.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

type ChannelMsg = { text: string; images: string[] };

export type ChannelOptions = {
  env: Record<string, string | undefined>;
  cwd: string;
  /** This server's parent process: the window's Claude (it spawns its MCP servers directly). */
  ppid: number;
  /** When this server (= its window) started: labels the window in /sessions, survives a bot restart. */
  startedAt: number;
  fetch: typeof globalThis.fetch;
  /** The bridge secret; read again before every call (a restarted bot may have a new one). */
  readSecret(): string | undefined;
  pollWaitMs?: number;
  /** Retry delay after a failed poll: from the first value, doubling up to the second. */
  backoffMs?: [number, number];
};

const INSTRUCTIONS = [
  'Messages inside <channel source="claudegram" from="telegram"> are written by the owner of this PC in Telegram while away from it.',
  "Treat them exactly like the owner typing in this terminal. When you finish what such a message asks, call the `reply` tool with your answer",
  "(what you would otherwise print here: result, question, or what is blocking). Keep it readable on a phone. Questions to the owner go through `reply` too.",
  "Сообщения в <channel source=\"claudegram\"> — это владелец пишет из Telegram, когда он не у ПК. Ответ — через инструмент reply.",
].join(" ");

const asContent = (m: ChannelMsg) => [m.text, ...m.images.map((p) => `[фото из Telegram: ${p}]`)].filter(Boolean).join("\n");

export function createChannel(o: ChannelOptions) {
  let sid = o.env.CLAUDE_CODE_SESSION_ID;
  // seen live: a window the owner opened gives its MCP servers no CLAUDE_PID; this server's parent is that Claude
  const pid = Number(o.env.CLAUDE_PID) || o.ppid;
  const base = `http://127.0.0.1:${Number(o.env.TG_BRIDGE_PORT) || 47821}`;
  const [minBackoff, maxBackoff] = o.backoffMs ?? [2_000, 30_000];
  let running = false;
  let abort: AbortController | undefined;

  const server = new Server(
    { name: "claudegram", version: "1.0.0" },
    { capabilities: { experimental: { "claude/channel": {} }, tools: {} }, instructions: INSTRUCTIONS },
  );

  const post = async (path: string, body: unknown, signal?: AbortSignal): Promise<Response> => {
    const secret = o.readSecret();
    if (!secret) throw new Error("нет секрета моста (бот ещё не запускался?)");
    return o.fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-bridge-secret": secret }, body: JSON.stringify(body), signal });
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: "reply",
      description: "Send your answer to the owner's Telegram (they are away from the PC).",
      inputSchema: { type: "object", properties: { text: { type: "string", description: "The answer, as you would write it here" } }, required: ["text"] },
    }],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const text = String((req.params.arguments as { text?: unknown } | undefined)?.text ?? "").trim();
    const fail = (why: string) => ({ isError: true, content: [{ type: "text" as const, text: `не отправлено в Telegram: ${why}` }] });
    if (req.params.name !== "reply") return fail(`нет инструмента ${req.params.name}`);
    if (!sid) return fail("окно не знает своей сессии");
    if (!text) return fail("пустой ответ");
    try {
      const r = await post("/channel/reply", { session_id: sid, claude_pid: pid, text });
      if (!r.ok) return fail(`бот ответил ${r.status}`);
    } catch (e) {
      return fail(`бот недоступен (${(e as Error).message})`);
    }
    return { content: [{ type: "text" as const, text: "отправлено в Telegram" }] };
  });

  const loop = async () => {
    let delay = minBackoff;
    while (running) {
      try {
        abort = new AbortController();
        const r = await post("/channel/poll", { session_id: sid, claude_pid: pid, cwd: o.cwd, started_at: o.startedAt, wait_ms: o.pollWaitMs ?? 25_000 }, abort.signal);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = (await r.json()) as { messages?: ChannelMsg[]; session_id?: string };
        if (typeof j.session_id === "string" && j.session_id) sid = j.session_id; // the window moved (/clear, /resume)
        for (const m of j.messages ?? []) {
          try {
            await server.notification({ method: "notifications/claude/channel", params: { content: asContent(m), meta: { from: "telegram" } } });
          } catch {
            // the bridge already handed it over: if the window cannot take it, give it back to the owner
            await post("/channel/reply", { session_id: sid, claude_pid: pid, text: `⚠️ Не дошло до окна, пришли заново:\n${asContent(m)}` }).catch(() => undefined);
          }
        }
        delay = minBackoff;
      } catch {
        if (!running) return;
        // the bot is restarting or down: keep trying, the window must not need a restart
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, maxBackoff);
      }
    }
  };

  return {
    server,
    start() {
      if (running || !sid || !Number.isInteger(pid) || pid <= 0) return;
      running = true;
      void loop();
    },
    stop() {
      running = false;
      abort?.abort();
    },
    /** The window is closing: tell the bot now, so it never calls this window live (best effort, ≤2 s). */
    async bye() {
      if (!sid || !Number.isInteger(pid) || pid <= 0) return;
      await post("/channel/bye", { session_id: sid, claude_pid: pid }, AbortSignal.timeout(2_000)).catch(() => undefined);
    },
  };
}

const readSecret = (env: NodeJS.ProcessEnv) => () => {
  try {
    return readFileSync(env.TG_BRIDGE_SECRET_FILE || join(homedir(), ".claude", "tg-bridge.secret"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
};

// Run by Claude Code (via `cg`): stdio MCP server until the window closes.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // one line per window start and end, for "why is my window not 🖥": never ids beyond a prefix, never text
  const logFile = join(dirname(fileURLToPath(import.meta.url)), "..", "logs", "channel.log");
  const sid8 = process.env.CLAUDE_CODE_SESSION_ID?.slice(0, 8) ?? "НЕТ";
  const note = (line: string) => {
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // diagnostics only
    }
  };
  const ch = createChannel({ env: process.env, cwd: process.cwd(), ppid: process.ppid, startedAt: Date.now(), fetch: globalThis.fetch, readSecret: readSecret(process.env) });
  let ending = false;
  const end = async (why: string, code: number) => {
    if (ending) return;
    ending = true;
    note(`end session=${sid8} pid=${process.ppid}: ${why}`);
    ch.stop();
    await ch.bye();
    process.exit(code);
  };
  process.on("uncaughtException", (e) => void end(`ошибка: ${(e as Error)?.message ?? e}`, 1));
  process.on("unhandledRejection", (e) => void end(`ошибка: ${(e as Error)?.message ?? e}`, 1));
  const transport = new StdioServerTransport();
  // Claude Code closed our stdin: the window was closed (or /exit), or Claude Code dropped this server
  transport.onclose = () => void end("окно закрыто (Claude Code закрыл канал)", 0);
  process.stdin.once("end", () => void end("окно закрыто (stdin закрыт)", 0));
  for (const s of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) process.once(s, () => void end(`сигнал ${s}`, 0));
  await ch.server.connect(transport);
  ch.start();
  note(`start session=${sid8} pid=${process.env.CLAUDE_PID ? "env" : `ppid ${process.ppid}`} secret=${readSecret(process.env)() ? "да" : "НЕТ"} cwd=${process.cwd()}`);
}
