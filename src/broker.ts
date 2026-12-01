import type { Pending, Registry } from "./registry.js";

export class Interrupted extends Error {}
/** The daemon is stopping: terminal hooks should hand the request back to the CLI's own dialog. */
export class ShuttingDown extends Interrupted {}
/** The request was resolved elsewhere (e.g. answered in the terminal). */
export class Withdrawn extends Interrupted {}

export type OpenRequest = Omit<Pending, "tgMessageIds" | "createdAt" | "rounds">;
/** Sends the request to Telegram; returns the ids of the sent messages. */
export type Notify = () => Promise<number[]>;

type Waiter = {
  req: OpenRequest;
  notify: Notify;
  resolvers: { resolve: (reply: string) => void; reject: (e: Error) => void }[];
  rounds: number;
  shown: boolean;
  ids: number[];
  createdAt: number;
};

/**
 * Pending permission requests / questions, one shown per session at a time (FIFO).
 * No timeout: a request waits until the user answers or cancelAll() is called.
 */
export class Broker {
  private queues = new Map<string, Waiter[]>();

  constructor(private readonly reg: Registry) {}

  open(session: string, req: OpenRequest, notify: Notify): Promise<string> {
    const q = this.queue(session);
    const same = q.find((w) => w.req.dedupeKey === req.dedupeKey);
    return new Promise<string>((resolve, reject) => {
      if (same) {
        same.resolvers.push({ resolve, reject });
        same.rounds += 1;
        if (same.shown) void this.writePending(session, same);
        return;
      }
      q.push({ req, notify, resolvers: [{ resolve, reject }], rounds: 0, shown: false, ids: [], createdAt: Date.now() });
      if (q.length === 1) void this.show(session);
    });
  }

  /** Deliver the user's reply to the request currently shown for this session. */
  answer(session: string, reply: string): boolean {
    const q = this.queues.get(key(session));
    const head = q?.[0];
    if (!q || !head || !head.shown) return false;
    q.shift();
    for (const r of head.resolvers) r.resolve(reply);
    void this.next(session);
    return true;
  }

  /**
   * Remove one request that was resolved elsewhere (e.g. answered in the terminal).
   * Rejects its waiters with Interrupted; returns the Telegram message ids it had, or undefined.
   */
  withdraw(session: string, dedupeKey: string): number[] | undefined {
    const q = this.queues.get(key(session));
    const idx = q?.findIndex((w) => w.req.dedupeKey === dedupeKey) ?? -1;
    if (!q || idx < 0) return undefined;
    const [w] = q.splice(idx, 1);
    for (const r of w.resolvers) r.reject(new Withdrawn("решено в другом месте"));
    if (idx === 0) void this.next(session);
    return w.ids;
  }

  /** Drop every request of one session (turn interrupted/stopped/ended). Others are untouched. */
  cancelSession(session: string, reason: string): void {
    const q = this.queues.get(key(session));
    if (!q) return;
    this.queues.delete(key(session));
    for (const w of q) for (const r of w.resolvers) r.reject(new Interrupted(reason));
    void this.reg.update(session, (r) => ({ ...r, pending: undefined }));
  }

  /** Dedupe keys of every request (shown or queued) of a session. */
  pendingKeys(session: string): string[] {
    return (this.queues.get(key(session)) ?? []).map((w) => w.req.dedupeKey);
  }

  hasPending(session: string): boolean {
    return (this.queues.get(key(session))?.length ?? 0) > 0;
  }

  cancelAll(reason: string, kind: "interrupt" | "shutdown" = "interrupt"): void {
    for (const [k, q] of this.queues) {
      for (const w of q) for (const r of w.resolvers) r.reject(kind === "shutdown" ? new ShuttingDown(reason) : new Interrupted(reason));
      this.queues.delete(k);
      const rec = this.reg.all().find((r) => key(r.name) === k);
      if (rec) void this.reg.update(rec.name, (r) => ({ ...r, pending: undefined }));
    }
  }

  private queue(session: string): Waiter[] {
    let q = this.queues.get(key(session));
    if (!q) this.queues.set(key(session), (q = []));
    return q;
  }

  private async show(session: string): Promise<void> {
    const head = this.queues.get(key(session))?.[0];
    if (!head) return;
    try {
      head.ids = await head.notify();
      head.shown = true;
      await this.writePending(session, head);
    } catch (e) {
      this.queues.get(key(session))?.shift();
      for (const r of head.resolvers) r.reject(e as Error);
      await this.next(session);
    }
  }

  private async next(session: string): Promise<void> {
    const q = this.queues.get(key(session));
    if (q && q.length) return this.show(session);
    this.queues.delete(key(session));
    await this.reg.update(session, (r) => ({ ...r, pending: undefined }));
  }

  private writePending(session: string, w: Waiter): Promise<void> {
    return this.reg.update(session, (r) => ({
      ...r,
      pending: { ...w.req, tgMessageIds: w.ids, createdAt: w.createdAt, rounds: w.rounds },
    }));
  }
}

const key = (s: string) => s.trim().toLowerCase();
