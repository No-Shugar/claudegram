/**
 * Take a session over from its plain terminal window (not `cg`): on the owner's tap in Telegram the bot closes that
 * window's Claude and runs the session itself. Only the pid a hook reported for this session is ever closed, and only
 * while it is still that Claude (a pid Windows gave to another program since is left alone).
 */
import { execFile } from "node:child_process";
import { deliver, ensureRecord } from "./actions.js";
import type { BotState } from "./bot-state.js";
import type { CommandDeps } from "./commands.js";
import { escapeHtml } from "./format.js";

export type ProcInfo = { name: string; commandLine: string; startedAt: number; parentPid?: number };
export type Procs = {
  info(pid: number): Promise<ProcInfo | undefined>;
  kill(pid: number): Promise<void>;
  /** Direct child processes (to see that a window's shell runs nothing but that Claude). */
  children?(pid: number): Promise<{ pid: number; name: string }[]>;
  /** Every running Claude (claude.exe, or node running Claude Code), to see one the bot never heard of. */
  claudes?(): Promise<{ pid: number; parentPid?: number }[]>;
};

const SHELL = /^(powershell|pwsh|cmd|bash)(\.exe)?$/i;

/**
 * The shell of the window's tab, to close it with the window (seen live 2026-12-09: a tab left after Claude was killed
 * printed mouse codes on every move). Only a shell, older than Claude, running nothing else but Claude (and conhost).
 */
async function tabShell(procs: Procs, claudePid: number): Promise<{ pid: number; startedAt: number } | undefined> {
  const c = await procs.info(claudePid).catch(() => undefined);
  if (!c?.parentPid || !procs.children) return undefined;
  const sh = await procs.info(c.parentPid).catch(() => undefined);
  if (!sh || !SHELL.test(sh.name) || !Number.isFinite(sh.startedAt) || sh.startedAt > c.startedAt) return undefined;
  const others = (await procs.children(c.parentPid).catch(() => undefined))?.filter((k) => k.pid !== claudePid && !/^conhost(\.exe)?$/i.test(k.name));
  return others && others.length === 0 ? { pid: c.parentPid, startedAt: sh.startedAt } : undefined;
}

/** The same shell process (same start time), with no child left but conhost. */
async function shellStillEmpty(procs: Procs, sh: { pid: number; startedAt: number }): Promise<boolean> {
  const now = await procs.info(sh.pid).catch(() => undefined);
  if (!now || !SHELL.test(now.name) || now.startedAt !== sh.startedAt || !procs.children) return false;
  const kids = await procs.children(sh.pid).catch(() => undefined);
  return !!kids && kids.every((k) => /^conhost(\.exe)?$/i.test(k.name));
}
export type TakeoverDeps = CommandDeps & { procs: Procs; /** test hooks */ waitMs?: number; stepMs?: number };

// claude.exe (native install), or node running the npm Claude Code CLI — not any node with "claude" in a path
const isClaude = (p: ProcInfo) => /^claude(\.exe)?$/i.test(p.name) || (/^node(\.exe)?$/i.test(p.name) && /@anthropic-ai[\\/]claude-code[\\/]/i.test(p.commandLine));

/** Still the window the hook reported: Claude, started (a readable time) no later than the hook saw it. */
async function stillThat(procs: Procs, w: { pid: number; at: number }): Promise<boolean> {
  const p = await procs.info(w.pid).catch(() => undefined);
  // started after the hook → the pid was reused by something else; unreadable time → cannot tell, never kill
  return !!p && isClaude(p) && Number.isFinite(p.startedAt) && p.startedAt <= w.at;
}

/** The session's plain windows whose recorded Claude process is still running. */
export async function liveWindows(state: BotState, procs: Procs, sid: string): Promise<{ pid: number; busy: boolean }[]> {
  const out: { pid: number; busy: boolean }[] = [];
  for (const w of state.windowsOf(sid)) if (await stillThat(procs, w)) out.push({ pid: w.pid, busy: w.busy });
  return out;
}

const say = (d: CommandDeps, t: string) => d.reply(escapeHtml(t));

/** Close the window (if open) and enter the session as the bot's own. */
export async function takeOver(d: TakeoverDeps, sessionId: string): Promise<"taken" | "failed" | "missing" | "cg"> {
  let name = d.reg.all().find((r) => r.sessionId === sessionId)?.name;
  if (!name) {
    const s = await d.findSessionById?.(sessionId);
    if (!s) {
      await say(d, "Не нашёл эту сессию (удалена?). Покажу свежий список: /sessions");
      return "missing";
    }
    name = await ensureRecord(d, s, s.customTitle || s.summary || s.sessionId);
  }
  // a cg window takes Telegram messages itself: never closed this way (an old button may be tapped after cg opened it)
  if (d.channels?.liveFor(sessionId)) {
    await d.reg.update(name, (r) => ({ ...r, origin: "terminal" }));
    await d.state.setCurrent(name);
    await say(d, `🖥 «${name}» уже открыта в окне cg — окно не трогаю. Ты в ней: пиши, сообщения идут прямо туда.`);
    return "cg";
  }
  const cgPids = new Set((d.channels?.windows() ?? []).map((w) => w.pid));
  let closed = 0;
  for (const w of d.state.windowsOf(sessionId)) {
    // checked again right before the kill: the owner's tap may come long after the question
    if (cgPids.has(w.pid) || !(await stillThat(d.procs, w))) continue;
    const shell = await tabShell(d.procs, w.pid); // looked up while Claude still runs (its parent is known)
    await d.procs.kill(w.pid).catch(() => undefined);
    const until = Date.now() + (d.waitMs ?? 10_000);
    // Ruling: waiting for the process to exit stands in for "transcript stops changing" — its only writer is gone
    while (await d.procs.info(w.pid).catch(() => undefined)) {
      if (Date.now() > until) {
        await say(d, `Не смог закрыть окно «${name}» на ПК — сессию не трогаю, чтобы не было двух копий. Сообщения будут ждать это окно.`);
        return "failed";
      }
      await new Promise((r) => setTimeout(r, d.stepMs ?? 250));
    }
    closed++;
    // Claude is gone; its empty tab goes too (best effort: a tab left open is only cosmetic) — checked again first:
    // still that shell, and nothing started in it meanwhile
    if (shell && (await shellStillEmpty(d.procs, shell))) await d.procs.kill(shell.pid).catch(() => undefined);
  }
  await d.state.forgetWindows(sessionId);
  const queued = d.reg.get(name)?.queue ?? [];
  // like «/use X!»: the bot owns it now; the outside-change check starts from this moment
  await d.reg.update(name, (r) => ({ ...r, origin: "bot", updatedAt: Date.now() }));
  await d.state.setCurrent(name);
  // a Claude the bot does not know still runs (taken after the ask): never claim the window is closed
  const stray = await unknownClaude(d);
  const where = [
    closed ? "Окно на ПК закрыто." : stray ? "" : "Окно на ПК уже закрыто.",
    stray ? "На ПК работает Claude, о котором бот не знает: если в нём эта сессия, закрой его, когда будешь у ПК, иначе будут две копии." : "",
  ].filter(Boolean).join(" ");
  await say(d, `💬 Теперь ты в «${name}». ${where} Пиши. Вернёшься к ПК: cg → выбери эту сессию.`);
  if (queued.length) {
    try {
      // what waited for the window goes in first; cleared only once it went in (or was shown back)
      await deliver(d, name, queued.join("\n\n"), [], undefined, true);
    } catch (e) {
      await say(d, `⚠️ Не смог отправить то, что ждало окно (${(e as Error).message}). Пришли заново:\n${queued.map((t) => `• ${t}`).join("\n")}`);
    }
    await d.reg.update(name, (r) => ({ ...r, queue: r.queue.slice(queued.length) }));
  }
  return "taken";
}

/**
 * A message for a terminal session found no cg window. If no window has the session open, the bot takes it (no queue,
 * no «/use X!»); a Claude on the PC the bot never heard of (opened while the bot was down?) may be it: ask.
 * "window" = a window has it, the message waits for that window as before.
 */
export async function adoptIfClosed(d: TakeoverDeps, sessionId: string): Promise<"taken" | "failed" | "missing" | "cg" | "window" | "ask"> {
  if (d.channels?.liveFor(sessionId)) return "window";
  if ((await liveWindows(d.state, d.procs, sessionId)).length) return "window";
  if (await unknownClaude(d)) {
    // no way to ask: keep waiting for a window (the owner gets the «queued» note), never take it on a guess
    if (!d.replyButtons) return "window";
    const name = d.reg.all().find((r) => r.sessionId === sessionId)?.name ?? sessionId.slice(0, 8);
    await d.replyButtons(
      `🖥 Окна с «${name}» бот не видит, но на ПК работает Claude, о котором он не знает (может, это она — открыта, пока бот был выключен). Бот его не закроет. Сообщение ждёт окно. Если заберёшь, а та сессия открыта в том окне, получатся две копии — закрой то окно сам, когда будешь у ПК.`, // plain text
      [[{ text: "Забрать всё равно", data: `k:${sessionId}` }], [{ text: "Ждать окно", data: `w:${sessionId}` }]],
    );
    return "ask";
  }
  return takeOver(d, sessionId);
}

/**
 * A Claude runs on the PC that no hook reported as a window (still that process: a reused pid is unknown again), that
 * is no cg window and not the bot's own session. Cannot list → true (never guess "no other copy").
 */
export async function unknownClaude(d: Pick<TakeoverDeps, "state" | "procs" | "channels">): Promise<boolean> {
  const all = d.procs.claudes ? await d.procs.claudes().catch(() => undefined) : undefined;
  if (!all) return true;
  const cg = new Set((d.channels?.windows() ?? []).map((w) => w.pid));
  const seen = d.state.allWindows();
  for (const p of all) {
    if (cg.has(p.pid) || p.parentPid === process.pid) continue;
    const w = seen.find((x) => x.pid === p.pid);
    if (!w || !(await stillThat(d.procs, w))) return true;
  }
  return false;
}

const run = (file: string, args: string[]) =>
  new Promise<string>((ok, fail) => execFile(file, args, { windowsHide: true, timeout: 15_000 }, (e, out) => (e ? fail(e) : ok(String(out)))));

/** Windows: one process by pid (CIM), and a forced close of exactly that pid. */
export function winProcs(): Procs {
  const check = (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`bad pid ${pid}`);
  };
  return {
    async info(pid) {
      check(pid);
      const ps = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { "$($p.Name)\`t$(([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds())\`t$($p.ParentProcessId)\`t$($p.CommandLine)" }`;
      const out = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps])).trim();
      if (!out) return undefined;
      const [name, started, parent, ...cmd] = out.split("\t");
      return { name, startedAt: Number(started), parentPid: Number(parent) || undefined, commandLine: cmd.join("\t") };
    },
    async children(pid) {
      check(pid);
      const ps = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId)\`t$($_.Name)" }`;
      const out = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps])).trim();
      return out ? out.split(/\r?\n/).map((l) => l.split("\t")).map(([p, n]) => ({ pid: Number(p), name: n })) : [];
    },
    async claudes() {
      const ps = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'claude.exe' -or ($_.Name -eq 'node.exe' -and $_.CommandLine -match '@anthropic-ai[\\\\/]claude-code[\\\\/]') } | ForEach-Object { "$($_.ProcessId)\`t$($_.ParentProcessId)" }`;
      const out = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps])).trim();
      return out ? out.split(/\r?\n/).map((l) => l.split("\t")).map(([p, pp]) => ({ pid: Number(p), parentPid: Number(pp) || undefined })) : [];
    },
    async kill(pid) {
      check(pid);
      await run("taskkill.exe", ["/PID", String(pid), "/F"]);
    },
  };
}
