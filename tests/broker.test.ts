import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Broker, Interrupted } from "../src/broker.js";
import { Registry } from "../src/registry.js";

async function setup() {
  const reg = new Registry(join(mkdtempSync(join(tmpdir(), "brk-")), "r.json"));
  await reg.load();
  await reg.upsert({ name: "atlas", cwd: "E:\\a", origin: "bot", status: "working", queue: [], tgMessageIds: [], updatedAt: 1 });
  return { reg, broker: new Broker(reg) };
}
const req = { id: "r1", kind: "permission" as const, toolName: "Bash", summary: "npm test", dedupeKey: "k1" };

afterEach(() => vi.useRealTimers());

describe("Broker", () => {
  it("notifies once, records pending, and resolves with the user's reply", async () => {
    const { reg, broker } = await setup();
    const notify = vi.fn(async () => [101, 102]);
    const p = broker.open("atlas", req, notify);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending?.tgMessageIds).toEqual([101, 102]));
    expect(notify).toHaveBeenCalledOnce();
    expect(broker.hasPending("atlas")).toBe(true);
    expect(broker.answer("atlas", "да")).toBe(true);
    await expect(p).resolves.toBe("да");
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeUndefined());
    expect(broker.hasPending("atlas")).toBe(false);
  });

  it("deduplicates a repeated request (hook retry round) without notifying again", async () => {
    const { reg, broker } = await setup();
    const notify = vi.fn(async () => [1]);
    const p1 = broker.open("atlas", req, notify);
    const p2 = broker.open("atlas", { ...req, id: "r2" }, notify);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending?.rounds).toBe(1));
    expect(notify).toHaveBeenCalledOnce();
    broker.answer("atlas", "ок");
    await expect(p1).resolves.toBe("ок");
    await expect(p2).resolves.toBe("ок");
  });

  it("queues a different concurrent request and notifies it only after the first is answered", async () => {
    const { reg, broker } = await setup();
    const notify1 = vi.fn(async () => [1]);
    const notify2 = vi.fn(async () => [2]);
    const p1 = broker.open("atlas", req, notify1);
    const p2 = broker.open("atlas", { ...req, id: "r2", dedupeKey: "k2", summary: "rm x" }, notify2);
    await vi.waitFor(() => expect(notify1).toHaveBeenCalledOnce());
    expect(notify2).not.toHaveBeenCalled();
    broker.answer("atlas", "да");
    await expect(p1).resolves.toBe("да");
    await vi.waitFor(() => expect(reg.get("atlas")?.pending?.dedupeKey).toBe("k2"));
    expect(notify2).toHaveBeenCalledOnce();
    broker.answer("atlas", "нет");
    await expect(p2).resolves.toBe("нет");
  });

  it("withdraw removes one request (answered elsewhere), rejects its waiters and shows the next", async () => {
    const { reg, broker } = await setup();
    const notify2 = vi.fn(async () => [2]);
    const p1 = broker.open("atlas", req, async () => [1]);
    const p2 = broker.open("atlas", { ...req, id: "r2", dedupeKey: "k2" }, notify2);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending?.dedupeKey).toBe("k1"));
    expect(broker.withdraw("atlas", "k1")).toEqual([1]);
    await expect(p1).rejects.toBeInstanceOf(Interrupted);
    await vi.waitFor(() => expect(notify2).toHaveBeenCalledOnce());
    broker.answer("atlas", "да");
    await expect(p2).resolves.toBe("да");
    expect(broker.withdraw("atlas", "nope")).toBeUndefined();
  });

  it("cancelSession drops every request of one session and leaves others alone", async () => {
    const { reg, broker } = await setup();
    await reg.upsert({ name: "other", cwd: "E:\\o", origin: "bot", status: "working", queue: [], tgMessageIds: [], updatedAt: 1 });
    const a = broker.open("atlas", req, async () => [1]);
    const b = broker.open("other", req, async () => [2]);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeDefined());
    broker.cancelSession("atlas", "стоп");
    await expect(a).rejects.toBeInstanceOf(Interrupted);
    expect(broker.hasPending("other")).toBe(true);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeUndefined());
    broker.answer("other", "да");
    await expect(b).resolves.toBe("да");
  });

  it("answer without a pending request returns false", async () => {
    const { broker } = await setup();
    expect(broker.answer("atlas", "да")).toBe(false);
  });

  it("cancelAll rejects every waiter with Interrupted and clears pending", async () => {
    const { reg, broker } = await setup();
    const p = broker.open("atlas", req, async () => [5]);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeDefined());
    broker.cancelAll("restart");
    await expect(p).rejects.toBeInstanceOf(Interrupted);
    await vi.waitFor(() => expect(reg.get("atlas")?.pending).toBeUndefined());
  });

  it("waits with no timeout", async () => {
    vi.useFakeTimers();
    const { broker } = await setup();
    let settled = false;
    broker.open("atlas", req, async () => [1]).then(() => (settled = true), () => (settled = true));
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(settled).toBe(false);
    expect(broker.hasPending("atlas")).toBe(true);
  });

  it("a notify failure rejects the waiter instead of hanging silently", async () => {
    const { broker } = await setup();
    await expect(broker.open("atlas", req, async () => { throw new Error("telegram down"); })).rejects.toThrow("telegram down");
    expect(broker.hasPending("atlas")).toBe(false);
  });
});
