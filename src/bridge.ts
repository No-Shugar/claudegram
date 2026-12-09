import { readFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { basename } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { classifyReply, decide } from "./approval.js";
import { Interrupted, ShuttingDown, Withdrawn, type Broker } from "./broker.js";
import { formatOutgoing, type Outgoing } from "./format.js";
import type { LlmCall } from "./llm.js";
import { maskSecrets } from "./mask.js";
import type { BotState } from "./bot-state.js";
import type { Registry } from "./registry.js";
import type { Channels } from "./channels.js";

export type BridgeDeps = {
  /** Who wrote to a session when — for the stale-terminal-window guard. */
  state?: BotState;
  reg: Registry;
  broker: Broker;
  llm: LlmCall;
  send(m: Outgoing): Promise<number[]>;
  /** Replace a sent message's text (HTML, as formatOutgoing produces). */
  edit(messageId: number, html: string): Promise<void>;
  /** How long Stop waits for the final answer to reach the transcript. Default 3000 ms. */
  stopWaitMs?: number;
  /** Diagnostics (masked by the daemon's logger). */
  log?(...parts: unknown[]): void;
  /** True while the bot itself runs this session (SDK): its hooks are silent, but never adopt it then. */
  botRunning?(name: string): boolean;
  /** Windows started with `cg` (claudegram's channel server inside): messages go straight into them. */
  channels?: Channels;
};

/**
 * Hooks fire only in terminal windows (they skip TG_BOT_SESSION). A session the bot knows as its own that shows
 * up here is open in a terminal right now: make it a terminal record, so Telegram text is queued for that
 * window (handed over at Stop) instead of the bot resuming a second copy over it.
 */
async function adoptTerminal(d: BridgeDeps, sid: string | undefined): Promise<void> {
  if (!sid) return;
  const rec = d.reg.all().find((r) => r.origin === "bot" && r.sessionId === sid);
  if (!rec || d.botRunning?.(rec.name)) return;
  await d.reg.update(rec.name, (x) => ({ ...x, origin: "terminal" }));
  d.log?.("adopted terminal", rec.name);
}

type HookInput = {
  session_id?: string;
  /** The window's Claude process (hooks and the channel server add it): lets the channel follow /clear, /resume. */
  claude_pid?: number | string;
  /** Channel requests only. */
  text?: string;
  wait_ms?: number;
  started_at?: number;
  transcript_path?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  permission_suggestions?: unknown[];
};

const MAX_BODY = 256 * 1024;

const STALE_MS = 10 * 60_000;
const normPath = (p: string) => p.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();

/**
 * Registry name for a terminal session. Same session_id → same record. A stale terminal record of the
 * same folder (no pending, idle >10 min) is taken over by the new session. A live one, or a same-named
 * folder elsewhere, gets its own name (folder + short session id). A bot session's name is never reused.
 */
export function terminalName(reg: Registry, cwd: string, sessionId: string): string {
  const mine = reg.all().find((r) => r.origin === "terminal" && r.sessionId === sessionId);
  if (mine) return mine.name;
  const base = basename(cwd.replace(/[\\/]+$/, "")) || cwd;
  const candidate = reg.get(base) && reg.get(base)!.origin !== "terminal" ? `${base}-терминал` : base;
  const rec = reg.get(candidate);
  if (!rec) return candidate;
  const stale = rec.origin === "terminal" && !rec.pending && Date.now() - rec.updatedAt > STALE_MS;
  if (stale && normPath(rec.cwd) === normPath(cwd)) return candidate;
  return `${base}-${sessionId.slice(0, 4)}`;
}

/** True for a line where the owner typed a prompt (not a tool result): the start of the current turn. */
const isPrompt = (m: any) =>
  m?.type === "user" && (typeof m.message?.content === "string" || (Array.isArray(m.message?.content) && !m.message.content.some((b: any) => b?.type === "tool_result")));

/** Best effort: the last assistant text of the CURRENT turn in the CLI transcript (never an older turn's). */
async function lastAssistantText(path?: string, max = 600): Promise<string> {
  if (!path) return "";
  try {
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n").slice(-200).reverse();
    for (const l of lines) {
      let m: any;
      try {
        m = JSON.parse(l);
      } catch {
        continue; // a line still being written
      }
      if (m?.isSidechain) continue; // a subagent's line, not the main conversation
      if (isPrompt(m)) break;
      if (m?.type !== "assistant") continue;
      const t = (m.message?.content ?? []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n").trim();
      if (t) return t.length > max ? "…" + t.slice(-max) : t;
    }
  } catch {
    // transcript unreadable — the request is still asked, just without the "why"
  }
  return "";
}

const detailOf = (tool: string, input: Record<string, unknown>) => {
  for (const k of ["command", "file_path", "path", "url"]) if (typeof input[k] === "string") return `${tool}: ${input[k]}`;
  return `${tool}: ${JSON.stringify(input).slice(0, 1500)}`;
};

const hookOut = (decision: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

function secretOk(given: unknown, secret: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MARK = "✔️ решено на ПК";

/** What one bridge remembers between hook calls: the messages it showed, and who was answered from Telegram. */
class BridgeState {
  /** dedupeKey → the Telegram message, so marking it keeps the request readable */
  shown = new Map<string, Outgoing>();
  /** session ids whose current turn got an answer from Telegram → their result goes to Telegram at Stop */
  private answeredByTg = new Set<string>();

  constructor(private readonly d: BridgeDeps) {}

  /** Kept on disk when there is a BotState: seen live 30.11, a restart mid-turn lost the result otherwise. */
  async markTg(sid: string): Promise<void> {
    if (this.d.state) await this.d.state.markTgTurn(sid);
    else this.answeredByTg.add(sid);
  }

  async takeTg(sid: string): Promise<boolean> {
    return this.d.state ? this.d.state.takeTgTurn(sid) : this.answeredByTg.delete(sid);
  }

  /**
   * The CLI does NOT kill the hook when the owner answers in the terminal (verified live), so the bridge
   * learns it indirectly: a newer request or the end of the turn means older requests were resolved at the PC.
   */
  resolvedAtPc(name: string, keys: string[]): void {
    for (const k of keys) this.mark(k, this.d.broker.withdraw(name, k));
  }

  mark(key: string, ids: number[] | undefined): void {
    const msg = this.shown.get(key);
    this.shown.delete(key);
    const chunks = msg ? formatOutgoing(msg) : [];
    // Mark only the last message of the request; the others keep their text untouched.
    const id = ids?.[ids.length - 1];
    if (id === undefined) return;
    const base = msg ? chunks[ids!.length - 1] : undefined;
    if (msg && !base) return; // ids and chunks disagree — leave the text alone rather than erase it
    const html = base ? `${base}\n\n${MARK}` : MARK;
    if (html.length > 4096) return; // no room for the mark: the request text matters more
    void this.d.edit(id, html).catch(() => undefined);
  }
}

/**
 * Live (2026-11-28 11:37Z) the ✅ carried the turn's first text although the final answer was created 0.2 s
 * before Stop. Unproven whether it was already on disk when we read it, so stopHook logs what it saw.
 * The turn is settled when its last user/assistant line (main thread, not a subagent) is assistant text,
 * not a tool call or a tool result.
 */
async function turnSettled(path: string): Promise<boolean> {
  try {
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n").slice(-200).reverse();
    for (const l of lines) {
      let m: any;
      try {
        m = JSON.parse(l);
      } catch {
        continue;
      }
      if (m?.isSidechain || (m?.type !== "user" && m?.type !== "assistant")) continue;
      const blocks: any[] = Array.isArray(m.message?.content) ? m.message.content : [];
      return m.type === "assistant" && blocks.some((b) => b?.type === "text" && b.text?.trim()) && !blocks.some((b) => b?.type === "tool_use");
    }
  } catch {
    // unreadable: stop waiting
    return true;
  }
  return false;
}

/** The final answer of the turn that just ended, once the transcript settles (or "" if it never does). */
async function finalAnswer(path: string | undefined, waitMs: number): Promise<{ text: string; settled: boolean; waitedMs: number }> {
  const t0 = Date.now();
  if (!path) return { text: "", settled: false, waitedMs: 0 };
  let settled = await turnSettled(path);
  while (!settled && Date.now() - t0 < waitMs) {
    await new Promise((r) => setTimeout(r, 250));
    settled = await turnSettled(path);
  }
  // Unsettled: the newest text is from BEFORE the last tool call — never pass it off as the result.
  return { text: settled ? await lastAssistantText(path, 3500) : "", settled, waitedMs: Date.now() - t0 };
}

/** For the log: type, sidechain flag and timestamp of the transcript's last lines. */
async function tailShape(path?: string): Promise<string> {
  if (!path) return "no transcript";
  try {
    return (await readFile(path, "utf8")).trimEnd().split("\n").slice(-3).map((l) => {
      try {
        const m = JSON.parse(l);
        const kinds = Array.isArray(m.message?.content) ? m.message.content.map((x: any) => x?.type).join("+") : typeof m.message?.content;
        return `${m.type}${m.isSidechain ? "(side)" : ""}[${kinds}]@${m.timestamp ?? "?"}`;
      } catch {
        return "partial";
      }
    }).join(" | ");
  } catch (e) {
    return "unreadable: " + (e as Error).message;
  }
}

/** Stop hook: hand one queued Telegram message to the terminal session so Claude continues with it. */
async function stopHook(st: BridgeState, d: BridgeDeps, h: HookInput, res: import("node:http").ServerResponse, seen: (busy: boolean) => Promise<void> | undefined): Promise<void> {
  const rec = h.session_id ? d.reg.all().find((r) => r.origin === "terminal" && r.sessionId === h.session_id) : undefined;
  if (rec) st.resolvedAtPc(rec.name, d.broker.pendingKeys(rec.name));
  const next = rec?.queue[0];
  // a queued Telegram message handed over starts the next turn right away
  await seen(next !== undefined);
  if (rec && next !== undefined) {
    await d.reg.update(rec.name, (x) => ({ ...x, queue: x.queue.slice(1), status: "working" }));
    // the owner wrote this from Telegram: the turn it starts reports its result back there
    if (h.session_id) await st.markTg(h.session_id);
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ decision: "block", reason: `Пользователь написал в Telegram: ${next}` }));
  }
  res.writeHead(200, { "content-type": "application/json" }).end("{}");
  // The turn really ended. If the owner answered it from Telegram, they are away: show them how it ended.
  if (rec && h.session_id && (await st.takeTg(h.session_id))) {
    const seen = await tailShape(h.transcript_path);
    const r = await finalAnswer(h.transcript_path, d.stopWaitMs ?? 3000);
    d.log?.("stop result", rec.name, `settled=${r.settled}`, `waited=${r.waitedMs}ms`, `at-stop: ${seen}`);
    const body = r.text || "ход завершён — итог смотри в терминале";
    await d.send({ kind: "done", project: rec.name, origin: "terminal", body }).catch(() => undefined);
  }
}

const MAX_WAIT_MS = 30_000;

/** A `cg` window asks for its messages (long poll). It is a terminal session: make sure the bot knows it as one. */
async function channelPoll(d: BridgeDeps, h: HookInput, pid: number, res: ServerResponse): Promise<void> {
  if (!d.channels || !h.session_id || !Number.isInteger(pid) || pid <= 0) return void res.writeHead(400).end();
  // the server keeps the id it started with; after /clear a hook moved its window to a new session
  const sid = d.channels.resolveSid(pid, h.session_id);
  const wait = Math.min(Math.max(Number(h.wait_ms) || 0, 0), MAX_WAIT_MS);
  // its window said bye: a late poll must not bring it back nor re-create its record (waits, so no tight loop)
  if (d.channels.isGone(pid)) {
    await d.channels.poll({ sid, pid, cwd: h.cwd ?? "" }, Math.max(wait, 1_000)); // ≥1 s even if it asked for none
    return void (res.destroyed || res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: [], session_id: sid })));
  }
  await adoptTerminal(d, sid);
  const cwd = h.cwd ?? "";
  const name = terminalName(d.reg, cwd, sid);
  if (d.reg.get(name)) await d.reg.update(name, (x) => ({ ...x, sessionId: sid, cwd: cwd || x.cwd, origin: "terminal" }));
  else await d.reg.upsert({ name, sessionId: sid, cwd, origin: "terminal", status: "idle", queue: [], tgMessageIds: [], updatedAt: Date.now() });
  const startedAt = Number(h.started_at) > 0 ? Number(h.started_at) : undefined;
  const messages = await d.channels.poll({ sid, pid, cwd, startedAt }, wait);
  if (res.destroyed) {
    // the window went away mid-poll: put the messages back, the next poll (or the sweep) gets them
    for (const m of messages) d.channels.push(sid, m);
    return;
  }
  if (messages.length) d.log?.("channel delivered", messages.length, "to", name); // counts only, never the text
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages, session_id: sid }));
}

/** Claude in a `cg` window answered the owner (the channel's reply tool): send it to Telegram as the session's answer. */
async function channelReply(st: BridgeState, d: BridgeDeps, h: HookInput, pid: number, res: ServerResponse): Promise<void> {
  const sid = h.session_id && d.channels && Number.isInteger(pid) && pid > 0 ? d.channels.resolveSid(pid, h.session_id) : h.session_id;
  const rec = sid ? d.reg.all().find((r) => r.sessionId === sid) : undefined;
  if (!rec || typeof h.text !== "string" || !h.text.trim()) return void res.writeHead(rec ? 400 : 404).end();
  // answered here: the Stop fallback must not send the same turn again
  await st.takeTg(sid!);
  d.channels?.heard(sid!);
  await d.send({ kind: "done", project: rec.name, origin: "terminal", body: h.text });
  d.log?.("channel reply", rec.name, `${h.text.length} chars`);
  res.writeHead(200).end();
}

/** Localhost HTTP endpoint the terminal PermissionRequest hook talks to. */
export function startBridge(port: number, secret: string, d: BridgeDeps): Promise<Server> {
  const st = new BridgeState(d);
  const srv = createServer(async (req, res) => {
    const PATHS = ["/permission", "/stop", "/prompt-check", "/session-start", "/channel/poll", "/channel/reply", "/channel/bye"];
    if (req.method !== "POST" || !PATHS.includes(req.url ?? "")) return void res.writeHead(404).end();
    if (!secretOk(req.headers["x-bridge-secret"], secret)) return void res.writeHead(403).end();

    let raw = "";
    for await (const c of req) {
      raw += c;
      if (raw.length > MAX_BODY) return void res.writeHead(413).end();
    }
    let h: HookInput;
    try {
      h = JSON.parse(raw);
    } catch {
      return void res.writeHead(400).end();
    }
    const pid = Number(h.claude_pid);
    // the channel server's own requests carry the id it started with: never let them move the channel back
    if (req.url === "/channel/poll") return void (await channelPoll(d, h, pid, res));
    if (req.url === "/channel/reply") return void (await channelReply(st, d, h, pid, res));
    if (req.url === "/channel/bye") {
      const done = !!h.session_id && Number.isInteger(pid) && pid > 0 && !!d.channels?.closed(pid, h.session_id);
      d.log?.("channel bye", h.session_id?.slice(0, 8) ?? "?", done ? "closed" : "unknown");
      return void res.writeHead(200).end();
    }
    await adoptTerminal(d, h.session_id);
    // a hook from a `cg` window: its Claude now reports this session (/clear, /resume) — the channel follows
    if (d.channels && h.session_id && Number.isInteger(pid) && pid > 0 && d.channels.rebind(pid, h.session_id)) d.log?.("channel rebind", `pid ${pid}`, "→", h.session_id.slice(0, 8));
    // any hook of a cg window (permission, end of a turn, start) = Claude is alive there
    if (h.session_id) d.channels?.heard(h.session_id);
    // which process holds this session's window: the owner may close it from Telegram to take the session over
    const seen = (busy?: boolean) =>
      h.session_id && Number.isInteger(pid) && pid > 0 ? d.state?.seeWindow(h.session_id, pid, Date.now(), busy) : undefined;
    if (req.url === "/stop") return void (await stopHook(st, d, h, res, seen));
    const json = (o: unknown) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
    // A terminal window (re)loaded this session — /resume, startup: from now on it shows everything.
    if (req.url === "/session-start") {
      await seen(false);
      if (h.session_id) await d.state?.markTerminalLoaded(h.session_id);
      return json({});
    }
    // Before a prompt from a terminal window: did the bot write to this session after the window loaded it?
    if (req.url === "/prompt-check") {
      // the owner typed in this window: the turn that follows is theirs at the PC, not a Telegram one
      // (drops a mark left by a Telegram turn whose Stop never came — the window was closed mid-turn)
      if (h.session_id) await st.takeTg(h.session_id);
      const at = h.session_id ? d.state?.staleFor(h.session_id) : undefined;
      // a blocked prompt starts no turn
      await seen(at === undefined);
      if (at === undefined) return json({ block: false });
      const when = new Date(at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
      return json({
        block: true,
        reason: `⚠️ Эту сессию продолжали из Telegram (${when}). Окно показывает старое. Сделай /resume и выбери эту сессию — увидишь всё. Сообщение не отправлено.`,
      });
    }
    await seen(true); // a permission request: mid-turn
    const cwd = h.cwd ?? "";
    const tool = h.tool_name ?? "?";
    const input = h.tool_input ?? {};
    const sid = h.session_id ?? "unknown";
    const name = terminalName(d.reg, cwd, sid);
    const dedupeKey = `${sid}|${tool}|${JSON.stringify(input)}`;
    if (d.reg.get(name)) {
      // refresh: a new session may have taken over a stale record of this folder
      await d.reg.update(name, (x) => ({ ...x, sessionId: sid, cwd, origin: "terminal", status: "waiting", updatedAt: Date.now() }));
    } else {
      await d.reg.upsert({ name, sessionId: sid, cwd, origin: "terminal", status: "waiting", queue: [], tgMessageIds: [], updatedAt: Date.now() });
    }

    const isQuestion = tool === "AskUserQuestion";
    const questions = (input.questions as { question: string; options?: { label: string }[] }[] | undefined) ?? [];
    const why = await lastAssistantText(h.transcript_path);
    const msg: Outgoing = isQuestion
      ? { kind: "question", project: name, origin: "terminal", body: questions.map((q) => `${q.question}${q.options?.length ? `\nВарианты: ${q.options.map((o) => o.label).join(" / ")}` : ""}`).join("\n\n") }
      : { kind: "permission", project: name, origin: "terminal", body: `${why || "хочу выполнить действие"}\nМожно?`, detail: detailOf(tool, input) };

    // A newer request from the same terminal session: the older ones were answered at the PC.
    st.resolvedAtPc(name, d.broker.pendingKeys(name).filter((k) => k !== dedupeKey && k.startsWith(`${sid}|`)));

    let answered = false;
    res.on("close", () => {
      if (answered) return;
      // The hook process died: the owner answered in the terminal (or the CLI timed out).
      st.mark(dedupeKey, d.broker.withdraw(name, dedupeKey));
    });

    if (!st.shown.has(dedupeKey)) st.shown.set(dedupeKey, msg);
    try {
      const reply = await d.broker.open(name, { id: dedupeKey, kind: isQuestion ? "question" : "permission", toolName: tool, summary: maskSecrets(msg.detail ?? msg.body.slice(0, 200)), dedupeKey }, () => d.send(msg));
      let decision: Record<string, unknown>;
      if (isQuestion) {
        decision = { behavior: "allow", updatedInput: { ...input, answers: Object.fromEntries(questions.map((q) => [q.question, reply])), response: reply } };
      } else {
        const r = decide(await classifyReply(d.llm, msg.detail ?? tool, reply), reply, input, h.permission_suggestions as any) as Record<string, unknown>;
        decision = r.behavior === "allow" ? { behavior: "allow", ...(r.updatedPermissions ? { updatedPermissions: r.updatedPermissions } : {}) } : { behavior: "deny", message: r.message };
      }
      answered = true;
      st.shown.delete(dedupeKey);
      await st.markTg(sid);
      await d.reg.update(name, (x) => ({ ...x, status: "working", updatedAt: Date.now() }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(hookOut(decision)));
    } catch (e) {
      answered = true;
      st.shown.delete(dedupeKey);
      if (e instanceof ShuttingDown || e instanceof Withdrawn) {
        // non-200 → the hook exits quietly → the CLI shows its own permission dialog
        if (!res.writableEnded) res.writeHead(503).end();
        return;
      }
      if (e instanceof Interrupted) {
        if (!res.writableEnded) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(hookOut({ behavior: "deny", message: "Запрос в Telegram прерван", interrupt: true })));
        return;
      }
      if (!res.writableEnded) res.writeHead(500).end();
    }
  });
  return new Promise((ok, fail) => {
    srv.once("error", fail);
    srv.listen(port, "127.0.0.1", () => ok(srv));
  });
}
