/**
 * Terminal windows started with `cg`: each runs claudegram's channel server, which long-polls the bridge for
 * messages to its session and pushes them straight into the live window. Keyed by session id; the window's Claude
 * pid lets a hook move the channel when the window's session changes (/clear, /resume).
 */
export type ChannelMsg = { text: string; images: string[] };
export type ChannelWindow = { sid: string; pid: number; cwd: string; /** when the window's channel server started */ startedAt?: number };
/** A live window, with when the bot first saw it (to tell same-folder windows apart). */
export type LiveWindow = ChannelWindow & { since: number };

type Entry = ChannelWindow & {
  seen: number;
  since: number;
  queue: ChannelMsg[];
  waiter?: (m: ChannelMsg[]) => void;
  /** A message went in and the window has shown no sign of life since (reply, a hook). */
  sentAt?: number;
};

/** After a window's bye, its polls are ignored this long (one already on its way arrives within seconds). */
const GONE_MS = 30_000;
/** A window that has not polled for this long is gone (closed, killed): messages fall back to the old path. */
export const LIVE_MS = 60_000;

export class Channels {
  private bySid = new Map<string, Entry>();
  /** old session id → the one its window moved to (/clear, /resume); followed by current(). */
  private moved = new Map<string, string>();
  /** Channel-server pids that said bye (their window closed). */
  private gone = new Map<number, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The window asks for its messages: answered at once if some wait, else when one comes or after waitMs. */
  poll(w: ChannelWindow, waitMs: number): Promise<ChannelMsg[]> {
    // a poll that was already on its way when this window said bye: it must not bring the window back
    // (it waits out its time: an instant empty answer would make a client poll in a tight loop)
    if (this.isGone(w.pid)) return new Promise((r) => setTimeout(() => r([]), waitMs));
    this.gone.delete(w.pid);
    const e = this.bySid.get(w.sid);
    // another poll of this session is waiting: the newer window (or the same one, reconnecting) takes over
    e?.waiter?.([]);
    const entry: Entry = { ...w, seen: this.now(), since: w.startedAt ?? e?.since ?? this.now(), queue: e?.queue ?? [], sentAt: e?.sentAt };
    this.bySid.set(w.sid, entry);
    if (entry.queue.length) return Promise.resolve(entry.queue.splice(0));
    return new Promise((resolve) => {
      const timer = setTimeout(() => done([]), waitMs);
      const done = (m: ChannelMsg[]) => {
        clearTimeout(timer);
        if (entry.waiter === done) entry.waiter = undefined;
        entry.seen = this.now();
        resolve(m);
      };
      entry.waiter = done;
    });
  }

  /** Hand a message to the session's window. False: no live window — the caller uses the old path. */
  push(sid: string, m: ChannelMsg): boolean {
    const e = this.bySid.get(sid);
    if (!e || !this.live(e)) return false;
    if (e.waiter) e.waiter([m]);
    else e.queue.push(m);
    return true;
  }

  liveFor(sid: string | undefined): boolean {
    const e = sid ? this.bySid.get(sid) : undefined;
    return !!e && this.live(e);
  }

  /** A hook from the window whose Claude runs as `pid` now reports session `sid`: the channel follows it. */
  rebind(pid: number, sid: string): boolean {
    for (const [old, e] of this.bySid) {
      // a dead window's pid may already belong to another process (a plain claude window): never move it
      if (e.pid !== pid || old === sid || !this.live(e)) continue;
      // the same entry object: a waiting poll's closure keeps clearing the right waiter
      this.bySid.delete(old);
      this.moved.set(old, sid); // a button from a list shown before the move still finds this window
      e.sid = sid;
      this.bySid.set(sid, e);
      return true;
    }
    return false;
  }

  /** The session a window that once had `sid` is on now (follows /clear, /resume moves); `sid` itself if none. */
  current(sid: string): string {
    const seen = new Set<string>();
    while (this.moved.has(sid) && !seen.has(sid)) {
      seen.add(sid);
      sid = this.moved.get(sid)!;
    }
    return sid;
  }

  /** The session a polling window really is on: a hook may have moved it since the server started (/clear). */
  resolveSid(pid: number, sid: string): string {
    if (this.bySid.has(sid)) return sid;
    for (const e of this.bySid.values()) if (e.pid === pid && this.live(e)) return e.sid;
    return sid;
  }

  /**
   * The window's channel server says it is closing (seen live: a closed cg window was still "live" for a minute and
   * the owner was told to write into it). Only its own pid can close it. Queued messages go out with the next sweep.
   */
  closed(pid: number, sid: string): boolean {
    // noted even for a window the bot does not know (restarted, swept, bye before its first poll got in)
    this.gone.set(pid, this.now());
    // a pid is reused by Windows sooner or later: keep the list short (the in-flight poll comes within seconds)
    if (this.gone.size > 50) this.gone.delete(this.gone.keys().next().value!);
    const e = this.bySid.get(this.current(sid));
    if (!e || e.pid !== pid) return false;
    e.waiter?.([]);
    e.waiter = undefined;
    e.seen = -Infinity;
    return true;
  }

  /** This Claude's channel server said bye under GONE_MS ago: its polls are ignored. */
  isGone(pid: number): boolean {
    const bye = this.gone.get(pid);
    return bye !== undefined && this.now() - bye < GONE_MS;
  }

  /** Forget dead windows; give back what was queued for them, so it is never lost silently. */
  sweep(): { sid: string; messages: ChannelMsg[] }[] {
    const lost: { sid: string; messages: ChannelMsg[] }[] = [];
    for (const [sid, e] of this.bySid) {
      if (this.live(e)) continue;
      this.bySid.delete(sid);
      if (e.queue.length) lost.push({ sid, messages: e.queue });
    }
    return lost;
  }

  windows(): LiveWindow[] {
    return [...this.bySid.values()].filter((e) => this.live(e)).map(({ sid, pid, cwd, since }) => ({ sid, pid, cwd, since }));
  }

  /** A message was handed to this session's window: watch for a sign that Claude took it. */
  sent(sid: string): void {
    const e = this.bySid.get(sid);
    if (e && e.sentAt === undefined) e.sentAt = this.now();
  }

  /** The window answered or showed life (reply, permission request, end of a turn). */
  heard(sid: string): void {
    const e = this.bySid.get(this.current(sid));
    if (e) e.sentAt = undefined;
  }

  /** Sessions whose window took a message over `ms` ago and stayed silent; each reported once. */
  silent(ms: number): string[] {
    const out: string[] = [];
    for (const e of this.bySid.values()) {
      if (e.sentAt === undefined || this.now() - e.sentAt < ms) continue;
      e.sentAt = undefined;
      out.push(e.sid);
    }
    return out;
  }

  private live(e: Entry): boolean {
    return !!e.waiter || this.now() - e.seen <= LIVE_MS;
  }
}
