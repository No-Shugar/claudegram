import type { Intent } from "./llm.js";

/** A Claude Code session on disk (subset of the SDK's SDKSessionInfo). */
export type DiskSession = { sessionId: string; summary?: string; customTitle?: string; firstPrompt?: string; lastModified: number; cwd?: string };

/**
 * The last numbered list of sessions shown to the owner, so «2», «2. Atlas info.md — 28.11, 09:30» or
 * «во второй» can refer to it. If the list was a clarify, it also holds the request waiting for that choice.
 * Forgotten after ttlMs: an old number must not open a session.
 */
export class Picks {
  private items: DiskSession[] = [];
  private intent?: Intent;
  private at = -Infinity;
  /** The list is the last thing the owner saw (no session message since, no owner message since). */
  private last = false;

  constructor(private readonly ttlMs = 30 * 60_000, private readonly now: () => number = Date.now) {}

  set(items: DiskSession[], intent?: Intent): void {
    this.items = [...items];
    this.intent = intent;
    this.at = this.now();
    this.last = true;
  }

  /** A session's message went out after the list: a number now more likely answers that message. */
  supersede(): void {
    this.last = false;
  }

  /** True if the list was the last thing shown; counts for one owner message only. */
  takeLast(): boolean {
    const was = this.last && this.fresh();
    this.last = false;
    return was;
  }

  private fresh(): boolean {
    return this.now() - this.at <= this.ttlMs;
  }

  /** Session number n (1-based) of the shown list, if the list is still fresh. */
  get(n: number): DiskSession | undefined {
    return this.fresh() && Number.isInteger(n) && n >= 1 ? this.items[n - 1] : undefined;
  }

  /** The request that asked «which one?», if any and still fresh. */
  pendingIntent(): Intent | undefined {
    return this.fresh() ? this.intent : undefined;
  }

  clear(): void {
    this.items = [];
    this.intent = undefined;
    this.at = -Infinity;
    this.last = false;
  }
}

/** Display title of a disk session. */
export const titleOf = (s: DiskSession): string => (s.customTitle || s.summary || s.firstPrompt || s.sessionId).replace(/\s+/g, " ").trim().slice(0, 80);
