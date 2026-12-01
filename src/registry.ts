import { mkdir, readFile, rename, rm, writeFile, copyFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Origin } from "./format.js";

export type SessionStatus = "working" | "waiting" | "idle" | "error" | "stopped" | "limit" | "interrupted";

export type Pending = {
  id: string;
  kind: "permission" | "question";
  toolName: string;
  summary: string;
  tgMessageIds: number[];
  createdAt: number;
  dedupeKey: string;
  rounds: number;
};

export type SessionRecord = {
  name: string;
  sessionId?: string;
  cwd: string;
  origin: Origin;
  status: SessionStatus;
  pending?: Pending;
  queue: string[];
  widgetMessageId?: number;
  tgMessageIds: number[];
  updatedAt: number;
  /** Set by /model; unset = the terminal's default model (settings.json). */
  model?: "opus" | "sonnet";
};

const key = (name: string) => name.trim().toLowerCase();

/** Session records on disk. Writes are serialized and atomic (tmp file + rename). */
export class Registry {
  private records = new Map<string, SessionRecord>();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch {
      this.records.clear();
      return;
    }
    try {
      const list = JSON.parse(raw) as SessionRecord[];
      this.records = new Map(list.map((r) => [key(r.name), r]));
    } catch {
      await copyFile(this.file, this.file + ".bad");
      this.records.clear();
    }
  }

  get(name: string): SessionRecord | undefined {
    return this.records.get(key(name));
  }

  all(): SessionRecord[] {
    return [...this.records.values()];
  }

  bySessionId(id: string): SessionRecord | undefined {
    return this.all().find((r) => r.sessionId === id);
  }

  byTgMessage(msgId: number): SessionRecord | undefined {
    return this.all().find((r) => r.tgMessageIds.includes(msgId) || r.pending?.tgMessageIds.includes(msgId));
  }

  waiting(): SessionRecord[] {
    return this.all().filter((r) => r.pending);
  }

  upsert(r: SessionRecord): Promise<void> {
    return this.mutate((m) => void m.set(key(r.name), r));
  }

  /** Read-modify-write against the latest state (serialized), so concurrent field updates don't clobber. */
  update(name: string, fn: (r: SessionRecord) => SessionRecord): Promise<void> {
    return this.mutate((m) => {
      const cur = m.get(key(name));
      if (cur) m.set(key(name), fn(cur));
    });
  }

  remove(name: string): Promise<void> {
    return this.mutate((m) => void m.delete(key(name)));
  }

  private mutate(change: (m: Map<string, SessionRecord>) => void): Promise<void> {
    const run = this.writing.then(async () => {
      const next = new Map(this.records);
      change(next);
      await this.persist(next);
      this.records = next;
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  private async persist(map: Map<string, SessionRecord>): Promise<void> {
    const tmp = this.file + ".tmp";
    try {
      const body = JSON.stringify([...map.values()], null, 2);
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(tmp, body, "utf8");
      await rename(tmp, this.file);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }
}
