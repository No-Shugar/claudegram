import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";

export class AlreadyRunning extends Error {}

/** Exit code that tells scripts/start.ps1 not to restart (another instance is running). */
export const EXIT_ALREADY_RUNNING = 3;
/** Exit code for a configuration error (e.g. ANTHROPIC_API_KEY set): restarting would not help. */
export const EXIT_CONFIG = 2;
/** Local port held for the daemon's whole life: the single-instance lock. */
export const LOCK_PORT = 47823;

/**
 * One daemon at a time (a second one would fight over Telegram long polling).
 *
 * The lock is a listening port, not a PID: the OS frees it the moment the process dies (crash, kill,
 * power loss), so a PID reused by another program after a reboot can never block the start.
 * The marker file only remembers that the previous run did not shut down cleanly.
 */
export async function takeLock(dataDir: string, port = LOCK_PORT): Promise<{ crashedBefore: boolean; plannedRestart: boolean; release(): Promise<void> }> {
  // Whoever connects learns who holds the port — so a second start can tell the bot from a stranger.
  const srv: Server = createServer((s) => s.end(`${HELLO} ${process.pid}\n`));
  await new Promise<void>((ok, fail) => {
    srv.once("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "EADDRINUSE") return fail(e);
      void holderIsBot(port).then((bot) =>
        fail(
          bot
            ? new AlreadyRunning(`Бот уже запущен (порт ${port} занят им же). Второй экземпляр не стартую.`)
            : // Not exit 3: the supervisor must keep retrying, the stranger may go away.
              new Error(`Порт ${port} занят другой программой — не могу проверить, что бот запущен один. Освободи порт или задай LOCK_PORT в .env.`),
        ),
      );
    });
    srv.listen({ port, host: "127.0.0.1", exclusive: true }, () => ok());
  });
  srv.unref(); // the lock must not keep the process alive by itself
  const file = join(dataDir, "daemon.lock");
  mkdirSync(dataDir, { recursive: true });
  // scripts/restart.mjs leaves daemon.restart before killing the daemon; the supervisor moves it to
  // daemon.restarted when it honours it. Either one: an update, not a crash (said once).
  const markers = [join(dataDir, "daemon.restart"), join(dataDir, "daemon.restarted")];
  const plannedRestart = markers.some((m) => existsSync(m));
  for (const m of markers) rmSync(m, { force: true });
  const crashedBefore = existsSync(file) && !plannedRestart;
  writeFileSync(file, String(process.pid));
  return {
    crashedBefore,
    plannedRestart,
    release: async () => {
      rmSync(file, { force: true });
      await new Promise<void>((r) => srv.close(() => r()));
    },
  };
}

const HELLO = "claudegram";

/** Ask the program holding the port who it is (1 s max). Anything but our greeting = a stranger. */
function holderIsBot(port: number): Promise<boolean> {
  return new Promise((done) => {
    let got = "";
    const s = connect({ port, host: "127.0.0.1" });
    const finish = (v: boolean) => { s.destroy(); done(v); };
    s.setTimeout(1000, () => finish(got.startsWith(HELLO)));
    s.setEncoding("utf8");
    s.on("data", (c) => { got += c; if (got.length >= HELLO.length) finish(got.startsWith(HELLO)); });
    s.on("end", () => finish(got.startsWith(HELLO)));
    s.on("error", () => finish(false));
  });
}

const REPEAT_QUIET_MS = 6 * 60 * 60_000;

/**
 * Best effort: tell the owner why the daemon did not start. Never throws.
 * The logon task retries every 5 minutes, so the same failure is told at most once per 6 hours
 * (remembered in stateFile, if given).
 */
export async function notifyStartupFailure(
  env: Record<string, string | undefined>,
  message: string,
  fetchFn: typeof fetch = fetch,
  stateFile?: string,
): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const owner = env.ALLOWED_USER_ID?.trim() ?? "";
  if (!token || !/^\d+$/.test(owner) || owner === token.split(":")[0]) return false;
  if (stateFile) {
    try {
      const last = JSON.parse(readFileSync(stateFile, "utf8"));
      if (last.message === message && Date.now() - last.at < REPEAT_QUIET_MS) return false;
    } catch {
      // no record yet
    }
  }
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: Number(owner), text: `⚠️ Бот не запустился: ${message}` }),
    });
    if (res.ok && stateFile) {
      try {
        writeFileSync(stateFile, JSON.stringify({ message, at: Date.now() }));
      } catch {
        // best effort
      }
    }
    return res.ok;
  } catch {
    return false;
  }
}
