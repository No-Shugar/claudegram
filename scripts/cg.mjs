#!/usr/bin/env node
// `cg` = `claude` with claudegram's channel: what you write to this window's session in Telegram appears here at once,
// and Claude's answer goes back to Telegram.
//   cg            → pick a recent session of ANY folder (number), or Enter for a new one here
//   cg new        → a new session here, no question
//   cg <args>     → claude <args> (cg --resume, cg -c, ...)
// Claude Code asks once per start to confirm the development channel (it is not on Anthropic's allowlist).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { listLines, merge, plan } from "./cg-pick.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const config = join(root, "data", "cg-mcp.json");
mkdirSync(dirname(config), { recursive: true });
// a file, not an inline JSON argument: no quoting trouble on Windows
writeFileSync(config, JSON.stringify({ mcpServers: { claudegram: { command: process.execPath, args: [join(root, "dist", "channel.js")] } } }, null, 2));

/** What /resume shows, across all folders, newest first. */
async function recent() {
  if (process.env.CLAUDEGRAM_SESSIONS_JSON) return JSON.parse(process.env.CLAUDEGRAM_SESSIONS_JSON); // tests only
  const { getSessionInfo, listSessions } = await import("@anthropic-ai/claude-agent-sdk");
  const disk = await listSessions({ limit: 15, includeProgrammatic: false });
  // sessions the bot started from Telegram (SDK sessions — /resume hides them): from the bot's registry
  let bot = [];
  try {
    const raw = JSON.parse(readFileSync(join(root, "data", "registry.json"), "utf8"));
    const records = (Array.isArray(raw) ? raw : Object.values(raw.records ?? raw)).flat();
    const ids = records.filter((r) => r && r.origin === "bot" && r.sessionId).map((r) => r.sessionId);
    bot = (await Promise.all(ids.map((id) => getSessionInfo(id).catch(() => undefined)))).filter(Boolean);
  } catch {
    // no registry yet: only what /resume shows
  }
  return merge(disk, bot, 15);
}

/** No arguments: ask which session. Returns where and how to start claude, or undefined to quit. */
async function pick() {
  const here = process.cwd();
  let sessions = [];
  try {
    sessions = await recent();
  } catch (e) {
    console.log(`cg: список сессий не получился (${e.message}) — открываю новую сессию.`);
    return { cwd: here, args: [] };
  }
  if (!sessions.length) return { cwd: here, args: [] };
  console.log("Последние сессии (все папки):");
  for (const l of listLines(sessions)) console.log(l);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const p = plan(await rl.question("Номер сессии (Enter — новая здесь, q — выход): "), sessions, here);
      if (p?.quit) return undefined;
      if (p) {
        if (!existsSync(p.cwd)) {
          console.log(`Папки ${p.cwd} больше нет — открываю из текущей.`);
          p.cwd = here;
        }
        return p;
      }
      console.log("Нет такого номера.");
    }
  } finally {
    rl.close();
  }
}

const argv = process.argv.slice(2);
const start = argv.length === 0 ? await pick() : argv[0] === "new" && argv.length === 1 ? { cwd: process.cwd(), args: [] } : { cwd: process.cwd(), args: argv };
if (!start) process.exit(0);

const bin = process.env.CLAUDEGRAM_CLAUDE_BIN || "claude";
const pre = process.env.CLAUDEGRAM_CLAUDE_ARGS ? [process.env.CLAUDEGRAM_CLAUDE_ARGS] : []; // tests only
const args = [...pre, "--mcp-config", config, "--dangerously-load-development-channels", "server:claudegram", ...start.args];

// Ctrl+C belongs to claude, not to this launcher
process.on("SIGINT", () => {});
// the session's own folder: claude finds a session to resume only in the project it belongs to
const child = spawn(bin, args, { stdio: "inherit", cwd: start.cwd });
child.on("error", (e) => {
  console.error(`cg: не удалось запустить ${bin}: ${e.message}`);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 1));
