import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AlreadyRunning, notifyStartupFailure, takeLock } from "../src/lifecycle.js";

const dir = () => mkdtempSync(join(tmpdir(), "lc-"));
let nextPort = 48100 + Math.floor(Math.random() * 500);
const port = () => nextPort++;

describe("takeLock", () => {
  it("clean start: no previous lock → not a crash; release removes the marker", async () => {
    const d = dir();
    const lock = await takeLock(d, port());
    expect(lock.crashedBefore).toBe(false);
    expect(readFileSync(join(d, "daemon.lock"), "utf8")).toBe(String(process.pid));
    await lock.release();
    expect(existsSync(join(d, "daemon.lock"))).toBe(false);
  });

  it("a marker left behind (no clean shutdown) means the previous run crashed", async () => {
    const d = dir();
    writeFileSync(join(d, "daemon.lock"), "999999");
    const lock = await takeLock(d, port());
    expect(lock.crashedBefore).toBe(true);
    await lock.release();
  });

  it("refuses a second instance while the first holds the lock port", async () => {
    const d = dir();
    const p = port();
    const first = await takeLock(d, p);
    await expect(takeLock(dir(), p)).rejects.toBeInstanceOf(AlreadyRunning);
    await first.release();
  });

  it("seen live 30.11: a planned restart (scripts/restart.mjs) is not reported as a crash, and only once", async () => {
    const d = dir();
    writeFileSync(join(d, "daemon.lock"), "999999");
    writeFileSync(join(d, "daemon.restart"), "");
    const lock = await takeLock(d, port());
    expect(lock.crashedBefore).toBe(false);
    expect(lock.plannedRestart).toBe(true);
    expect(existsSync(join(d, "daemon.restart"))).toBe(false);
    await lock.release();
  });

  it("the supervisor's consumed marker (daemon.restarted) also means a planned restart, and is removed", async () => {
    const d = dir();
    writeFileSync(join(d, "daemon.lock"), "999999");
    writeFileSync(join(d, "daemon.restarted"), "");
    const lock = await takeLock(d, port());
    expect(lock).toMatchObject({ crashedBefore: false, plannedRestart: true });
    expect(existsSync(join(d, "daemon.restarted"))).toBe(false);
    await lock.release();
  });

  it("a stale marker whose PID now belongs to ANOTHER live program does not block the start (after a reboot)", async () => {
    const d = dir();
    writeFileSync(join(d, "daemon.lock"), String(process.ppid)); // a live process that is not the bot
    const lock = await takeLock(d, port());
    expect(lock.crashedBefore).toBe(true);
    await lock.release();
  });

  it("a FOREIGN program on the lock port is not taken for the bot: a retryable error, not AlreadyRunning", async () => {
    const p = port();
    const foreign = createServer((s) => s.end("HTTP/1.1 200 OK\r\n\r\nnot the bot"));
    await new Promise<void>((r) => foreign.listen(p, "127.0.0.1", () => r()));
    try {
      const err = await takeLock(dir(), p).then(() => undefined, (e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(AlreadyRunning); // exit 3 would stop the supervisor for good
      expect(String(err.message)).toContain(String(p));
    } finally {
      foreign.close();
    }
  });

  it("after release the port is free again (a restart works)", async () => {
    const p = port();
    await (await takeLock(dir(), p)).release();
    await (await takeLock(dir(), p)).release();
  });
});

describe("notifyStartupFailure", () => {
  it("tells the owner in Telegram why the bot did not start (e.g. ANTHROPIC_API_KEY set)", async () => {
    const fetchFn = vi.fn(async () => new Response("{}"));
    const ok = await notifyStartupFailure({ TELEGRAM_BOT_TOKEN: "123456789:" + "A".repeat(35), ALLOWED_USER_ID: "555" }, "Задан ANTHROPIC_API_KEY …", fetchFn as any);
    expect(ok).toBe(true);
    const [url, init] = fetchFn.mock.calls[0] as any;
    expect(url).toContain("/sendMessage");
    expect(JSON.parse(init.body)).toMatchObject({ chat_id: 555 });
    expect(JSON.parse(init.body).text).toContain("ANTHROPIC_API_KEY");
  });

  it("does nothing (returns false) when token or owner id is unusable", async () => {
    const fetchFn = vi.fn();
    expect(await notifyStartupFailure({ ALLOWED_USER_ID: "555" }, "x", fetchFn as any)).toBe(false);
    expect(await notifyStartupFailure({ TELEGRAM_BOT_TOKEN: "t", ALLOWED_USER_ID: "abc" }, "x", fetchFn as any)).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("the same startup failure is told once, not on every 5-minute retry; a different one is told", async () => {
    const env = { TELEGRAM_BOT_TOKEN: "123456789:" + "A".repeat(35), ALLOWED_USER_ID: "555" };
    const fetchFn = vi.fn(async () => new Response("{}"));
    const state = join(dir(), "startup-failure.json");
    expect(await notifyStartupFailure(env, "Задан ANTHROPIC_API_KEY", fetchFn as any, state)).toBe(true);
    expect(await notifyStartupFailure(env, "Задан ANTHROPIC_API_KEY", fetchFn as any, state)).toBe(false);
    expect(await notifyStartupFailure(env, "Порт занят", fetchFn as any, state)).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("an unusable place for the throttle record never stops the notice (e.g. DATA_DIR is a file)", async () => {
    const env = { TELEGRAM_BOT_TOKEN: "123456789:" + "A".repeat(35), ALLOWED_USER_ID: "555" };
    const fetchFn = vi.fn(async () => new Response("{}"));
    const aFile = join(dir(), "not-a-dir");
    writeFileSync(aFile, "x");
    expect(await notifyStartupFailure(env, "Задан ANTHROPIC_API_KEY", fetchFn as any, join(aFile, "sub", "startup-failure.json"))).toBe(true);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("never throws when Telegram is unreachable", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("offline"); });
    expect(await notifyStartupFailure({ TELEGRAM_BOT_TOKEN: "123456789:" + "A".repeat(35), ALLOWED_USER_ID: "555" }, "x", fetchFn as any)).toBe(false);
  });
});
