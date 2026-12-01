import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Registry, type SessionRecord } from "../src/registry.js";

const rec = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  name: "atlas", cwd: "E:\\atlas", origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1, ...over,
});
const file = () => join(mkdtempSync(join(tmpdir(), "reg-")), "registry.json");

describe("Registry", () => {
  it("persists records across instances", async () => {
    const f = file();
    const a = new Registry(f);
    await a.load();
    await a.upsert(rec({ sessionId: "s1" }));
    const b = new Registry(f);
    await b.load();
    expect(b.get("atlas")?.sessionId).toBe("s1");
  });

  it("finds a record by Telegram message id, including pending ones", async () => {
    const r = new Registry(file());
    await r.load();
    await r.upsert(rec({ tgMessageIds: [10] }));
    await r.upsert(rec({ name: "skill", tgMessageIds: [], pending: { id: "p", kind: "permission", toolName: "Bash", summary: "s", tgMessageIds: [20], createdAt: 1, dedupeKey: "k", rounds: 0 } }));
    expect(r.byTgMessage(10)?.name).toBe("atlas");
    expect(r.byTgMessage(20)?.name).toBe("skill");
    expect(r.byTgMessage(99)).toBeUndefined();
  });

  it("lists only records with a pending request as waiting", async () => {
    const r = new Registry(file());
    await r.load();
    await r.upsert(rec());
    await r.upsert(rec({ name: "w", pending: { id: "p", kind: "question", toolName: "AskUserQuestion", summary: "", tgMessageIds: [], createdAt: 1, dedupeKey: "k", rounds: 0 } }));
    expect(r.waiting().map((x) => x.name)).toEqual(["w"]);
  });

  it("looks names up case-insensitively and by session id", async () => {
    const r = new Registry(file());
    await r.load();
    await r.upsert(rec({ name: "Новый скил", sessionId: "abc" }));
    expect(r.get("новый СКИЛ")?.sessionId).toBe("abc");
    expect(r.bySessionId("abc")?.name).toBe("Новый скил");
  });

  it("keeps the old file intact when a write fails midway", async () => {
    const f = file();
    const r = new Registry(f);
    await r.load();
    await r.upsert(rec({ sessionId: "good" }));
    const before = readFileSync(f, "utf8");
    const spy = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => { throw new Error("boom"); });
    await expect(r.upsert(rec({ sessionId: "bad" }))).rejects.toThrow("boom");
    spy.mockRestore();
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(existsSync(f + ".tmp")).toBe(false);
  });

  it("update() applies concurrent changes to different fields without losing either", async () => {
    const r = new Registry(file());
    await r.load();
    await r.upsert(rec());
    await Promise.all([
      r.update("atlas", (x) => ({ ...x, status: "working" })),
      r.update("atlas", (x) => ({ ...x, queue: [...x.queue, "ещё сделай X"] })),
    ]);
    expect(r.get("atlas")?.status).toBe("working");
    expect(r.get("atlas")?.queue).toEqual(["ещё сделай X"]);
  });

  it("update() of a missing record is a no-op", async () => {
    const r = new Registry(file());
    await r.load();
    await r.update("nope", (x) => ({ ...x, status: "working" }));
    expect(r.get("nope")).toBeUndefined();
  });

  it("loads an empty registry when the file is missing", async () => {
    const r = new Registry(file());
    await r.load();
    expect(r.all()).toEqual([]);
  });

  it("survives a corrupted file by starting empty and keeping a .bad copy", async () => {
    const f = file();
    writeFileSync(f, "{not json");
    const r = new Registry(f);
    await r.load();
    expect(r.all()).toEqual([]);
    expect(existsSync(f + ".bad")).toBe(true);
  });
});
