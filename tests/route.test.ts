import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LlmCall } from "../src/llm.js";
import { Registry, type SessionRecord } from "../src/registry.js";
import { route, type Inbound } from "../src/route.js";
import { Picks } from "../src/picks.js";

const pending = (ids: number[]) => ({ id: "p", kind: "permission" as const, toolName: "Bash", summary: "npm test", tgMessageIds: ids, createdAt: 1, dedupeKey: "k", rounds: 0 });
const rec = (name: string, over: Partial<SessionRecord> = {}): SessionRecord => ({ name, cwd: "E:\\" + name, origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1, ...over });
const inb = (text: string, over: Partial<Inbound> = {}): Inbound => ({ text, images: [], fromVoice: false, ...over });

async function reg(...records: SessionRecord[]) {
  const r = new Registry(join(mkdtempSync(join(tmpdir(), "rt-")), "r.json"));
  await r.load();
  for (const x of records) await r.upsert(x);
  return r;
}
const noSessions = vi.fn(async () => []);
const llmSays = (v: unknown): LlmCall => vi.fn(async () => v);
const llmMustNotRun: LlmCall = vi.fn(async () => { throw new Error("llm should not be called"); });

describe("route", () => {
  it("asks which session when two are waiting and the reply is a bare 'да' (never approves either)", async () => {
    const r = await reg(rec("atlas", { pending: pending([1]) }), rec("Новый скил", { pending: pending([2]) }));
    const out = await route(inb("да"), r, llmMustNotRun, noSessions);
    expect(out.to).toBe("clarify");
    expect((out as any).candidates.sort()).toEqual(["atlas", "Новый скил"].sort());
  });

  it("with two waiting sessions, a non-bare yes is never assigned by the model's guess — it asks", async () => {
    const r = await reg(rec("A", { pending: pending([1]) }), rec("B", { pending: pending([2]) }));
    const out = await route(inb("да, делай"), r, llmSays({ intent: "message", session: "A", text: "да, делай" }), noSessions);
    expect(out.to).toBe("clarify");
  });

  it("a reply to a session's message goes to that session", async () => {
    const r = await reg(rec("atlas", { pending: pending([1]) }), rec("Новый скил", { pending: pending([2]) }));
    expect(await route(inb("да", { replyToMsgId: 2 }), r, llmMustNotRun, noSessions)).toEqual({ to: "answer", session: "Новый скил" });
  });

  it("a reply to an OLD message of a session that now waits on a different request is not an answer", async () => {
    const r = await reg(rec("atlas", { tgMessageIds: [3], pending: pending([9]) }));
    expect(await route(inb("да", { replyToMsgId: 3 }), r, llmMustNotRun, noSessions)).toEqual({ to: "stale", session: "atlas" });
  });

  it("a reply to a session without a pending request is a new message for it", async () => {
    const r = await reg(rec("atlas", { tgMessageIds: [7] }));
    expect(await route(inb("ещё сделай X", { replyToMsgId: 7 }), r, llmMustNotRun, noSessions)).toEqual({ to: "message", session: "atlas" });
  });

  it("a bare 'да' with exactly one waiting session answers it without calling the model", async () => {
    const r = await reg(rec("atlas", { pending: pending([1]) }), rec("other"));
    expect(await route(inb("да"), r, llmMustNotRun, noSessions)).toEqual({ to: "answer", session: "atlas" });
  });

  it("naming a waiting session answers it", async () => {
    const r = await reg(rec("atlas", { pending: pending([1]) }), rec("Новый скил", { pending: pending([2]) }));
    expect(await route(inb("по atlas — да"), r, llmMustNotRun, noSessions)).toEqual({ to: "answer", session: "atlas" });
  });

  it("opens a session found by title on disk", async () => {
    const r = await reg();
    const find = vi.fn(async () => [{ sessionId: "abc", summary: "Новый скил", customTitle: "Новый скил", cwd: "E:\\skills", lastModified: 1 }] as any);
    const out = await route(inb("открой сессию новый скил и поставь скил X"), r, llmSays({ intent: "open", session: "новый скил", text: "поставь скил X" }), find);
    expect(out.to).toBe("intent");
    expect((out as any).intent).toMatchObject({ intent: "open", text: "поставь скил X" });
    expect((out as any).found).toMatchObject({ sessionId: "abc", cwd: "E:\\skills" });
  });

  it("asks when the title matches several sessions", async () => {
    const r = await reg();
    const find = vi.fn(async () => [
      { sessionId: "a", summary: "скил для pdf", customTitle: "скил для pdf", cwd: "E:\\1", lastModified: 2 },
      { sessionId: "b", summary: "скил для xlsx", customTitle: "скил для xlsx", cwd: "E:\\2", lastModified: 1 },
    ] as any);
    const out = await route(inb("открой сессию скил"), r, llmSays({ intent: "open", session: "скил" }), find);
    expect(out).toMatchObject({ to: "clarify", candidates: ["скил для pdf", "скил для xlsx"] });
  });

  describe("chat mode — a current session gets every message", () => {
    it("plain text goes straight to the current session; the model is not asked", async () => {
      const r = await reg(rec("Atlas info.md"));
      expect(await route(inb("Что будет если сделать тесты независимыми?"), r, llmMustNotRun, noSessions, undefined, "Atlas info.md"))
        .toEqual({ to: "session", session: "Atlas info.md" });
    });

    it("a number goes to the session when the session wrote after the list (Claude may have asked «1 или 2?»)", async () => {
      const r = await reg(rec("x"));
      const picks = new Picks();
      picks.set([{ sessionId: "s", summary: "y", lastModified: 1 }] as any, { intent: "open", text: "t" });
      picks.supersede(); // a session message went out after the list
      expect(await route(inb("1"), r, llmMustNotRun, noSessions, picks, "x")).toEqual({ to: "session", session: "x" });
    });

    it("seen live 30.11: «1» right after /sessions enters session 1 of the list — not a message to the current one", async () => {
      const r = await reg(rec("x"));
      const picks = new Picks();
      picks.set([{ sessionId: "s", summary: "y", lastModified: 1 }] as any);
      expect(await route(inb("1"), r, llmMustNotRun, noSessions, picks, "x")).toEqual({ to: "enter", pick: 1 });
      // only the very next message: a later «1» is for the session again
      expect(await route(inb("1"), r, llmMustNotRun, noSessions, picks, "x")).toEqual({ to: "session", session: "x" });
    });

    it("seen live 30.11: «1» right after /sessions in the bot menu enters session 1 (no model guess)", async () => {
      const r = await reg();
      const picks = new Picks();
      picks.set([{ sessionId: "s", summary: "y", lastModified: 1 }] as any);
      expect(await route(inb("1."), r, llmMustNotRun, noSessions, picks)).toEqual({ to: "enter", pick: 1 });
    });

    it("a Telegram reply after the list also uses up «right after» (a later bare number is not a pick)", async () => {
      const r = await reg(rec("x", { tgMessageIds: [7] }));
      const picks = new Picks();
      picks.set([{ sessionId: "s", summary: "y", lastModified: 1 }] as any);
      await route(inb("ещё", { replyToMsgId: 7 }), r, llmMustNotRun, noSessions, picks, "x");
      expect(await route(inb("1"), r, llmMustNotRun, noSessions, picks, "x")).toEqual({ to: "session", session: "x" });
    });

    it("text that only starts with a number is not a pick", async () => {
      const r = await reg(rec("x"));
      const picks = new Picks();
      picks.set([{ sessionId: "s", summary: "y", lastModified: 1 }] as any);
      expect(await route(inb("2 теста упали, почини"), r, llmMustNotRun, noSessions, picks, "x")).toEqual({ to: "session", session: "x" });
    });

    it("the current session's pending request is answered by any text", async () => {
      const r = await reg(rec("x", { pending: pending([7]) }));
      expect(await route(inb("нет, сначала lint"), r, llmMustNotRun, noSessions, undefined, "x")).toEqual({ to: "answer", session: "x" });
    });

    it("a bare «да» never answers ANOTHER session's request while in session X", async () => {
      const r = await reg(rec("x"), rec("y", { pending: pending([9]) }));
      expect(await route(inb("да"), r, llmMustNotRun, noSessions, undefined, "x")).toEqual({ to: "session", session: "x" });
    });

    it("a reply to another session's 🔐 still answers THAT request", async () => {
      const r = await reg(rec("x"), rec("y", { pending: pending([9]) }));
      expect(await route(inb("да", { replyToMsgId: 9 }), r, llmMustNotRun, noSessions, undefined, "x")).toEqual({ to: "answer", session: "y" });
    });

    it("a current name the registry no longer has is ignored (menu behaviour)", async () => {
      const r = await reg();
      const out = await route(inb("покажи сессии"), r, llmSays({ intent: "sessions" }), noSessions, undefined, "gone");
      expect(out).toMatchObject({ to: "intent", intent: { intent: "sessions" } });
    });
  });

  describe("numbered picks (seen live: two sessions both titled «Atlas info.md»)", () => {
    const twins = [
      { sessionId: "new", summary: "Atlas info.md", cwd: "C:\\Users\\owner", lastModified: 2000 },
      { sessionId: "old", summary: "Atlas info.md", cwd: "C:\\Users\\owner", lastModified: 1000 },
    ];

    it("same titles: the clarify carries the sessions themselves (to be numbered) and the original request", async () => {
      const r = await reg();
      const out = await route(inb("посмотри на чем мы останавливались на сессии Atlas info.md"), r,
        llmSays({ intent: "open", session: "Atlas info.md", text: "посмотри на чем мы останавливались" }), vi.fn(async () => twins as any));
      expect(out).toMatchObject({ to: "clarify", intent: { intent: "open", text: "посмотри на чем мы останавливались" } });
      expect((out as any).disk.map((s: any) => s.sessionId)).toEqual(["new", "old"]);
    });

    it("answering a numbered clarify with «2. Atlas info.md — 28.11, 09:30» runs the ORIGINAL request in session 2", async () => {
      const r = await reg();
      const picks = new Picks();
      picks.set(twins as any, { intent: "open", session: "Atlas info.md", text: "посмотри на чем мы останавливались" });
      const out = await route(inb("2. Atlas info.md — 28.11, 09:30"), r, llmMustNotRun, noSessions, picks);
      expect(out).toMatchObject({ to: "intent", intent: { intent: "open", text: "посмотри на чем мы останавливались" }, found: { sessionId: "old" } });
    });

    it("after a shown list, «посмотри на чем остановились во второй» picks number 2 of that list", async () => {
      const r = await reg();
      const picks = new Picks();
      picks.set(twins as any);
      const out = await route(inb("посмотри на чем остановились во второй"), r,
        llmSays({ intent: "open", pick: 2, text: "посмотри на чем остановились" }), noSessions, picks);
      expect(out).toMatchObject({ to: "intent", intent: { intent: "open", text: "посмотри на чем остановились" }, found: { sessionId: "old" } });
    });

    it("seen live: «зайди на 2» after a list — the model said session \"2\"; it is pick 2, NOT the bot's «claudegram-2»", async () => {
      const r = await reg(rec("claudegram-2", { sessionId: "botsess" }));
      const picks = new Picks();
      picks.set(twins as any);
      const out = await route(inb("зайди на 2 и посмотри на чем мы останавливались"), r,
        llmSays({ intent: "open", session: "2", text: "посмотри на чем мы останавливались" }), noSessions, picks);
      expect(out).toMatchObject({ to: "intent", found: { sessionId: "old" } });
    });

    it("a bare number is never matched as a piece of a session name (no list shown → ask)", async () => {
      const r = await reg(rec("claudegram-2"));
      const out = await route(inb("зайди на 2"), r, llmSays({ intent: "open", session: "2" }), noSessions);
      expect(out.to).toBe("clarify");
    });

    it("a number with no list shown (or an expired one) is not taken as a pick", async () => {
      const r = await reg();
      let now = 0;
      const picks = new Picks(30 * 60_000, () => now);
      picks.set(twins as any, { intent: "open", text: "x" });
      now = 31 * 60_000;
      const out = await route(inb("2"), r, llmSays({ intent: "unknown" }), noSessions, picks);
      expect(out.to).toBe("intent");
      expect((out as any).found).toBeUndefined();
    });
  });

  it("asks (with no candidates) when the model names a session that exists nowhere", async () => {
    const r = await reg(rec("atlas"));
    const out = await route(inb("открой сессию марсоход"), r, llmSays({ intent: "open", session: "марсоход" }), noSessions);
    expect(out).toEqual({ to: "clarify", candidates: [] });
  });

  it("passes other intents through", async () => {
    const r = await reg();
    const out = await route(inb("запусти новую в E:\\orion: прогони тесты"), r, llmSays({ intent: "new", cwd: "E:\\orion", text: "прогони тесты" }), noSessions);
    expect(out).toEqual({ to: "intent", intent: { intent: "new", cwd: "E:\\orion", text: "прогони тесты" } });
  });
});
