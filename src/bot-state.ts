import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** A task to send into a session later (after the limit resets). Times are ms. */
export type LaterItem = { id: string; session: string; text: string; at: number; createdAt: number; claimedAt?: number };

type Data = {
  /** The session the owner is "in" (chat mode); undefined = bot menu. */
  current?: string;
  later: LaterItem[];
  /** Per Claude session id: when the bot last wrote to it, when a terminal window last loaded it. */
  touch: Record<string, { botAt?: number; terminalAt?: number }>;
  /** Reset time (ms) a bot session learned from a limit hit (SDK rate_limit_event). */
  limitReset?: number;
  /** Terminal sessions whose current turn was started from Telegram: its result goes back there (survives restarts). */
  tgTurns?: string[];
  /** The sessions behind the numbers of the last panel sent (the page only ever sends a number back). */
  panel?: PanelEntry[];
  /** That panel's snapshot time: the page sends it back, an older panel is refused. */
  panelStamp?: number;
  /** Plain terminal windows by their Claude's pid (from hooks): the session each shows, so one can be closed from Telegram. */
  termWindows?: Record<string, { sid: string; at: number; busy: boolean }>;
};

/** A window's Claude process as a hook reported it: `at` = when (a pid started later is someone else). */
export type TermWindow = { pid: number; at: number; busy: boolean };

export type PanelEntry = { id: string; title: string; cwd?: string };

const empty = (): Data => ({ later: [], touch: {} });

/** The bot's own state (data/bot-state.json). Writes are serialized and atomic (tmp + rename). */
export class BotState {
  private data: Data = empty();
  /** /later items being sent by THIS process (a claimed item not in here was cut off by a crash). */
  private inflight = new Set<string>();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch {
      this.data = empty();
      return;
    }
    try {
      const d = JSON.parse(raw) as Partial<Data>;
      this.data = { current: d.current, limitReset: d.limitReset, tgTurns: Array.isArray(d.tgTurns) ? d.tgTurns : [], panel: Array.isArray(d.panel) ? d.panel : [], panelStamp: typeof d.panelStamp === "number" ? d.panelStamp : undefined, later: Array.isArray(d.later) ? d.later : [], termWindows: d.termWindows && typeof d.termWindows === "object" ? d.termWindows : {}, touch: d.touch && typeof d.touch === "object" ? d.touch : {} };
    } catch {
      await copyFile(this.file, this.file + ".bad").catch(() => undefined);
      this.data = empty();
    }
  }

  current(): string | undefined {
    return this.data.current;
  }

  setCurrent(name: string | undefined): Promise<void> {
    return this.mutate((d) => void (d.current = name));
  }

  async addLater(i: Omit<LaterItem, "id" | "createdAt">): Promise<LaterItem> {
    const item: LaterItem = { ...i, id: randomUUID(), createdAt: Date.now() };
    await this.mutate((d) => void d.later.push(item));
    return item;
  }

  /**
   * Claim the items due at `now`: each is returned once (also across restarts). A claimed item stays on disk until
   * finishLater(), so a crash between claim and send is noticed (takeUnfinished) instead of losing it silently.
   */
  async takeDueLater(now: number): Promise<LaterItem[]> {
    let due: LaterItem[] = [];
    await this.mutate((d) => {
      due = d.later.filter((i) => i.at <= now && i.claimedAt === undefined);
      for (const i of due) i.claimedAt = now;
    });
    for (const i of due) this.inflight.add(i.id);
    return due.map((i) => ({ ...i }));
  }

  /** The item was sent (or its failure reported): forget it. */
  async finishLater(id: string): Promise<void> {
    this.inflight.delete(id);
    await this.mutate((d) => void (d.later = d.later.filter((i) => i.id !== id)));
  }

  /** Items claimed by an earlier run that died before finishing them — removed and returned once. */
  async takeUnfinished(): Promise<LaterItem[]> {
    let lost: LaterItem[] = [];
    await this.mutate((d) => {
      lost = d.later.filter((i) => i.claimedAt !== undefined && !this.inflight.has(i.id));
      d.later = d.later.filter((i) => !lost.includes(i));
    });
    return lost;
  }

  /** Waiting (not yet claimed) items. */
  laterItems(): LaterItem[] {
    return this.data.later.filter((i) => i.claimedAt === undefined).map((i) => ({ ...i }));
  }

  setLimitReset(at: number): Promise<void> {
    return this.mutate((d) => void (d.limitReset = at));
  }

  limitReset(): number | undefined {
    return this.data.limitReset;
  }

  setPanelEntries(e: PanelEntry[], stamp: number): Promise<void> {
    return this.mutate((d) => {
      d.panel = e.map((x) => ({ ...x }));
      d.panelStamp = stamp;
    });
  }

  panelStamp(): number | undefined {
    return this.data.panelStamp;
  }

  panelEntries(): PanelEntry[] {
    return (this.data.panel ?? []).map((x) => ({ ...x }));
  }

  markTgTurn(sessionId: string): Promise<void> {
    return this.mutate((d) => void (d.tgTurns = [...new Set([...(d.tgTurns ?? []), sessionId])]));
  }

  /** True once if this session's turn was started from Telegram (and forgets it). */
  async takeTgTurn(sessionId: string): Promise<boolean> {
    if (!this.data.tgTurns?.includes(sessionId)) return false;
    await this.mutate((d) => void (d.tgTurns = (d.tgTurns ?? []).filter((s) => s !== sessionId)));
    return true;
  }

  markBotWrote(sessionId: string, at = Date.now()): Promise<void> {
    return this.mutate((d) => void (d.touch[sessionId] = { ...d.touch[sessionId], botAt: at }));
  }

  markTerminalLoaded(sessionId: string, at = Date.now()): Promise<void> {
    return this.mutate((d) => void (d.touch[sessionId] = { ...d.touch[sessionId], terminalAt: at }));
  }

  /** When the bot wrote to this session after a terminal window last loaded it (that window is stale), else undefined. */
  staleFor(sessionId: string): number | undefined {
    const t = this.data.touch[sessionId];
    return t?.botAt !== undefined && t.botAt > (t.terminalAt ?? 0) ? t.botAt : undefined;
  }

  /** A hook from the window whose Claude is `pid` reports session `sid`; busy undefined keeps the last value. */
  seeWindow(sid: string, pid: number, at: number, busy?: boolean): Promise<void> {
    return this.mutate((d) => {
      const w = (d.termWindows ??= {});
      const prev = w[String(pid)];
      // keyed by pid: one window shows one session (after /clear or /resume its old one is no longer open there),
      // while one session may be open in two windows
      w[String(pid)] = { sid, at, busy: busy ?? (prev?.sid === sid ? prev.busy : false) };
    });
  }

  /** Every window last seen showing this session. */
  windowsOf(sid: string): TermWindow[] {
    return Object.entries(this.data.termWindows ?? {}).filter(([, x]) => x.sid === sid).map(([pid, x]) => ({ pid: Number(pid), at: x.at, busy: x.busy }));
  }

  /** Every plain window a hook reported (any session). */
  allWindows(): (TermWindow & { sid: string })[] {
    return Object.entries(this.data.termWindows ?? {}).map(([pid, x]) => ({ pid: Number(pid), at: x.at, busy: x.busy, sid: x.sid }));
  }

  forgetWindows(sid: string): Promise<void> {
    return this.mutate((d) => {
      for (const [pid, x] of Object.entries(d.termWindows ?? {})) if (x.sid === sid) delete d.termWindows![pid];
    });
  }

  private mutate(change: (d: Data) => void): Promise<void> {
    const run = this.writing.then(async () => {
      const next: Data = structuredClone(this.data);
      change(next);
      await this.persist(next);
      this.data = next;
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  private async persist(d: Data): Promise<void> {
    const tmp = this.file + ".tmp";
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(tmp, JSON.stringify(d, null, 2), "utf8");
      await rename(tmp, this.file);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }
}
