import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { CanUseTool, PermissionResult, renameSession as sdkRename } from "@anthropic-ai/claude-agent-sdk";
import { classifyReply, decide } from "./approval.js";
import type { Broker } from "./broker.js";
import type { Outgoing } from "./format.js";
import { maskSecrets } from "./mask.js";
import type { LlmCall, QueryFn } from "./llm.js";
import type { BotState } from "./bot-state.js";
import type { Registry, SessionRecord } from "./registry.js";

export class TooManySessions extends Error {}

export type Events = {
  send(m: Outgoing, replyTo?: number): Promise<number[]>;
  status(name: string, lastAction: string): void;
};

export type SessionDeps = {
  query: QueryFn;
  renameSession: typeof sdkRename;
  reg: Registry;
  broker: Broker;
  llm: LlmCall;
  ev: Events;
  max: number;
  /** For the "changed outside the bot" guard; injectable for tests. */
  getSessionInfo?: (sessionId: string) => Promise<{ lastModified: number } | undefined>;
  /** Records that the bot wrote to a session (the stale-terminal-window guard reads it). */
  state?: Pick<BotState, "markBotWrote" | "setLimitReset">;
  /** "default" (ask, the safe default) or "acceptEdits" (the owner's PERMISSION_MODE). */
  permissionMode?: "default" | "acceptEdits";
};

const OUTSIDE_WINDOW_MS = 10 * 60_000;
const OUTSIDE_SLACK_MS = 60_000;
const LIMIT_RECHECK_MS = 30 * 60_000;

export type ModelChoice = "sonnet" | "opus";

const APPEND_PROMPT =
  "Перед действием, требующим разрешения, одной строкой напиши, в какой части проекта ты работаешь и зачем это действие. " +
  "Пользователь читает тебя в Telegram с телефона — пиши коротко.";

/** Async queue used as the SDK's streaming input. */
class Inbox<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private ended = false;
  push(v: T) {
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false });
    else this.items.push(v);
  }
  end() {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

type Live = { inbox: Inbox<unknown>; q: { interrupt(): Promise<unknown>; close?(): void }; lastText: string; model?: ModelChoice; limited?: boolean; interrupted?: boolean };

const MEDIA: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };

async function userMessage(text: string, images: string[] = []) {
  const content: unknown[] = [{ type: "text", text }];
  for (const p of images) {
    const media_type = MEDIA[extname(p).toLowerCase()] ?? "image/jpeg";
    content.push({ type: "image", source: { type: "base64", media_type, data: (await readFile(p)).toString("base64") } });
  }
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}

function detailOf(input: Record<string, unknown>): string {
  for (const k of ["command", "file_path", "path", "url"]) if (typeof input[k] === "string") return input[k] as string;
  return JSON.stringify(input).slice(0, 1500);
}

function lastLines(t: string, max = 600): string {
  const s = t.trim();
  return s.length <= max ? s : "…" + s.slice(-max);
}

export class SessionManager {
  private live = new Map<string, Live>();

  constructor(private readonly d: SessionDeps) {}

  activeCount(): number {
    return this.live.size;
  }

  isActive(name: string): boolean {
    return this.live.has(key(name));
  }

  /** Start a NEW session (never resumes). Returns the name used — suffixed if the name is taken. */
  async start(name: string, cwd: string, prompt: string, images: string[] = [], model?: ModelChoice): Promise<string> {
    if (this.live.size >= this.d.max) throw new TooManySessions(`Уже работают ${this.live.size} сессии — максимум ${this.d.max}`);
    let unique = name;
    for (let n = 2; this.d.reg.get(unique); n++) unique = `${name}-${n}`;
    const rec: SessionRecord = { name: unique, cwd, origin: "bot", status: "working", queue: [], tgMessageIds: [], updatedAt: Date.now() };
    await this.d.reg.upsert(rec);
    await this.open(rec, prompt, images, model);
    return unique;
  }

  /** Minutes since the session was changed outside the bot, if that was within the last 10 min (live use); else undefined. */
  async changedOutsideMinutes(name: string): Promise<number | undefined> {
    const rec = this.d.reg.get(name);
    if (!rec?.sessionId || !this.d.getSessionInfo) return undefined;
    const info = await this.d.getSessionInfo(rec.sessionId).catch(() => undefined);
    if (!info || info.lastModified <= rec.updatedAt + OUTSIDE_SLACK_MS || Date.now() - info.lastModified >= OUTSIDE_WINDOW_MS) return undefined;
    return Math.max(1, Math.round((Date.now() - info.lastModified) / 60_000));
  }

  /** Deliver text to a session: queued if it is mid-turn, otherwise resumes it. */
  async send(name: string, text: string, images: string[] = [], model?: ModelChoice, force = false): Promise<"sent" | "queued"> {
    const rec = this.d.reg.get(name);
    if (!rec) throw new Error(`Нет сессии «${name}»`);
    if (this.live.has(key(name))) {
      await this.d.reg.update(name, (r) => ({ ...r, queue: [...r.queue, text] }));
      return "queued";
    }
    if (this.live.size >= this.d.max) throw new TooManySessions(`Уже работают ${this.live.size} сессии — максимум ${this.d.max}`);
    if (!force) {
      const min = await this.changedOutsideMinutes(name);
      if (min !== undefined) {
        throw new Error(`С сессией «${name}» работали вне бота (в терминале) ${min} мин назад. Если там она закрыта — напиши «продолжи ${name} принудительно».`);
      }
    }
    await this.d.reg.update(name, (r) => ({ ...r, status: "working", updatedAt: Date.now() }));
    // connector: an explicit model, else the one /model stored, else none (the terminal's default applies)
    await this.open(this.d.reg.get(name)!, text, images, model ?? rec.model);
    return "sent";
  }

  async interrupt(name: string): Promise<void> {
    this.d.broker.cancelSession(name, "прервано владельцем");
    const l = this.live.get(key(name));
    if (l) l.interrupted = true; // the SDK then ends the turn with an error result — that is not a failure
    await l?.q.interrupt();
  }

  async stop(name: string): Promise<void> {
    this.d.broker.cancelSession(name, "сессия закрыта");
    const l = this.live.get(key(name));
    if (l) {
      l.interrupted = true; // the turn's end (result or throw) is the owner's doing, not a failure
      await l.q.interrupt().catch(() => undefined);
      l.inbox.end();
      l.q.close?.();
      this.live.delete(key(name));
    }
    await this.d.reg.update(name, (r) => ({ ...r, status: "stopped", queue: [], updatedAt: Date.now() }));
  }

  private async open(rec: SessionRecord, text: string, images: string[], model?: ModelChoice): Promise<void> {
    const inbox = new Inbox<unknown>();
    inbox.push(await userMessage(text, images));
    const name = rec.name;
    const live: Live = { inbox, q: undefined as never, lastText: "", model };
    const q = this.d.query({
      prompt: inbox as AsyncIterable<any>,
      options: {
        cwd: rec.cwd,
        ...(model ? { model } : {}),
        permissionMode: this.d.permissionMode ?? "default",
        systemPrompt: { type: "preset", preset: "claude_code", append: APPEND_PROMPT },
        canUseTool: this.canUseTool(name, live),
        // env REPLACES the CLI environment, so inherit it; TG_BOT_SESSION tells the terminal
        // bridge hook to stay out (canUseTool already handles this session's permissions).
        // ECC_GATEGUARD=off: the owner approves from Telegram, the fact-forcing gate only blocks the first Bash here.
        env: { ...process.env, TG_BOT_SESSION: "1", ECC_GATEGUARD: "off" },
        ...(rec.sessionId ? { resume: rec.sessionId } : {}),
      },
    });
    live.q = q as unknown as Live["q"];
    this.live.set(key(name), live);
    void this.pump(name, live, q as AsyncIterable<any>, !rec.sessionId);
  }

  private async pump(name: string, live: Live, q: AsyncIterable<any>, isNew: boolean): Promise<void> {
    try {
      for await (const m of q) {
        if (m.type === "system" && m.subtype === "init" && m.session_id) {
          // this turn writes into that session: an open terminal window on it is stale from now on
          await this.d.state?.markBotWrote(m.session_id).catch(() => undefined);
          const rec = this.d.reg.get(name);
          if (rec?.sessionId !== m.session_id) {
            await this.d.reg.update(name, (r) => ({ ...r, sessionId: m.session_id }));
            if (isNew) await this.d.renameSession(m.session_id, name).catch(() => undefined);
          }
        } else if (m.type === "rate_limit_event" && m.rate_limit_info?.status === "rejected") {
          await this.limitHit(name, live, m.rate_limit_info.resetsAt);
        } else if (m.type === "assistant") {
          if (m.error === "rate_limit") await this.limitHit(name, live, undefined);
          for (const b of m.message?.content ?? []) {
            if (b.type === "text" && b.text) live.lastText = b.text;
            if (b.type === "tool_use") this.d.ev.status(name, `${b.name}`);
          }
        } else if (m.type === "result") {
          await this.finishTurn(name, live, m);
          return;
        }
      }
      await this.finishTurn(name, live, undefined);
    } catch (e) {
      if (live.interrupted) return void (await this.endInterrupted(name, live));
      this.live.delete(key(name));
      this.d.broker.cancelSession(name, "сессия упала");
      live.inbox.end();
      const first = String((e as Error)?.message ?? e).split("\n")[0];
      await this.d.reg.update(name, (r) => ({ ...r, status: "error", updatedAt: Date.now() }));
      await this.d.ev.send({ kind: "error", project: name, origin: "bot", body: `сессия упала: ${first}` });
    }
  }

  /** Pro limit hit: say so once, stop, and offer (never auto-start) to continue after the reset. */
  private async limitHit(name: string, live: Live, resetsAt?: number): Promise<void> {
    if (live.limited) return;
    live.limited = true;
    await this.d.reg.update(name, (r) => ({ ...r, status: "limit", updatedAt: Date.now() }));
    const resetMs = resetsAt ? (resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) : undefined;
    if (resetMs) await this.d.state?.setLimitReset(resetMs).catch(() => undefined); // /later falls back to it
    const when = resetMs ? `, сброс примерно в ${new Date(resetMs).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}` : "";
    await this.d.ev.send({ kind: "error", project: name, origin: "bot", body: `упёрлись в лимит Pro${when}. Сам не продолжу.` });
    const delay = resetMs ? Math.max(60_000, resetMs - Date.now() + 30_000) : LIMIT_RECHECK_MS;
    setTimeout(() => {
      if (this.d.reg.get(name)?.status !== "limit") return;
      void this.d.ev.send({ kind: "info", project: name, origin: "bot", body: `Лимит обновился, продолжить ${name}? Напиши «продолжи ${name}».` });
    }, delay).unref?.();
  }

  /** The owner said «стоп» (or closed the session) and was already told. What they wrote after «стоп» still goes in. */
  private async endInterrupted(name: string, live: Live): Promise<void> {
    if (this.live.get(key(name)) === live) this.live.delete(key(name));
    live.inbox.end();
    await this.d.reg.update(name, (r) => ({ ...r, status: r.status === "stopped" ? "stopped" : "interrupted", updatedAt: Date.now() }));
    this.d.ev.status(name, "прервано");
    if (this.d.reg.get(name)?.status !== "stopped") await this.drainQueue(name, live);
  }

  private async finishTurn(name: string, live: Live, result: any): Promise<void> {
    this.live.delete(key(name));
    // again at the end: a window that /resumed mid-turn has not seen the rest of this turn
    const sid = this.d.reg.get(name)?.sessionId;
    if (sid) await this.d.state?.markBotWrote(sid).catch(() => undefined);
    this.d.broker.cancelSession(name, "ход завершён");
    live.inbox.end();
    live.q.close?.();
    if (live.limited) return; // already reported; status stays "limit", queue waits for the owner
    if (live.interrupted) return this.endInterrupted(name, live);
    const ok = !result || result.subtype === "success";
    const body = (typeof result?.result === "string" && result.result) || live.lastText || (ok ? "готово" : `завершилось: ${result?.subtype}`);
    await this.d.reg.update(name, (r) => ({ ...r, status: ok ? "idle" : "error", updatedAt: Date.now() }));
    await this.d.ev.send({ kind: ok ? "done" : "error", project: name, origin: "bot", body: lastLines(body, 3500) });
    this.d.ev.status(name, ok ? "готово" : "ошибка");
    await this.drainQueue(name, live);
  }

  /** Start the next turn with the first message the owner queued while this one ran. */
  private async drainQueue(name: string, live: Live): Promise<void> {
    const next = this.d.reg.get(name)?.queue ?? [];
    if (next.length) {
      await this.d.reg.update(name, (r) => ({ ...r, queue: r.queue.slice(1) }));
      await this.send(name, next[0], [], live.model).catch(async (e) => {
        await this.d.ev.send({ kind: "error", project: name, origin: "bot", body: String((e as Error).message) });
      });
    }
  }

  private canUseTool(name: string, live: Live): CanUseTool {
    return async (toolName, input, opts): Promise<PermissionResult> => {
      const isQuestion = toolName === "AskUserQuestion";
      const questions = (input as any).questions as { question: string; options?: { label: string }[] }[] | undefined;
      const msg: Outgoing = isQuestion
        ? {
            kind: "question",
            project: name,
            origin: "bot",
            body: (questions ?? []).map((q) => `${q.question}${q.options?.length ? `\nВарианты: ${q.options.map((o) => o.label).join(" / ")}` : ""}`).join("\n\n"),
          }
        : { kind: "permission", project: name, origin: "bot", body: `${lastLines(live.lastText) || "хочу выполнить действие"}\nМожно?`, detail: `${toolName}: ${detailOf(input)}` };
      await this.d.reg.update(name, (r) => ({ ...r, status: "waiting" }));
      this.d.ev.status(name, isQuestion ? "ждёт ответа на вопрос" : `ждёт разрешения: ${toolName}`);
      let reply: string;
      const onAbort = () => this.d.broker.withdraw(name, opts.toolUseID);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        reply = await this.d.broker.open(
          name,
          { id: opts.toolUseID, kind: isQuestion ? "question" : "permission", toolName, summary: maskSecrets(msg.detail ?? msg.body.slice(0, 200)), dedupeKey: opts.toolUseID },
          () => this.d.ev.send(msg),
        );
      } catch (e) {
        return { behavior: "deny", message: `Запрос в Telegram не получил ответа: ${(e as Error).message}`, interrupt: true };
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
      }
      await this.d.reg.update(name, (r) => ({ ...r, status: "working" }));
      if (isQuestion) {
        const answers = Object.fromEntries((questions ?? []).map((q) => [q.question, reply]));
        return { behavior: "allow", updatedInput: { ...input, answers, response: reply } };
      }
      const cls = await classifyReply(this.d.llm, msg.detail ?? toolName, reply);
      return decide(cls, reply, input, opts.suggestions);
    };
  }
}

const key = (s: string) => s.trim().toLowerCase();
