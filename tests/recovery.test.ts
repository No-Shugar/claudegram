import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recoverOnStart } from "../src/recovery.js";
import { Registry, type SessionRecord } from "../src/registry.js";

const rec = (name: string, over: Partial<SessionRecord> = {}): SessionRecord => ({ name, cwd: "E:\\" + name, origin: "bot", status: "idle", queue: [], tgMessageIds: [], updatedAt: 1, ...over });

async function reg(...rs: SessionRecord[]) {
  const r = new Registry(join(mkdtempSync(join(tmpdir(), "rec-")), "r.json"));
  await r.load();
  for (const x of rs) await r.upsert(x);
  return r;
}

describe("recoverOnStart", () => {
  it("marks pending/working bot sessions interrupted, clears pending, and approves nothing", async () => {
    const r = await reg(
      rec("A", { status: "waiting", pending: { id: "p", kind: "permission", toolName: "Bash", summary: "Bash: rm -rf build", tgMessageIds: [1], createdAt: 1, dedupeKey: "k", rounds: 0 } }),
      rec("B", { status: "working" }),
      rec("C", { status: "idle" }),
    );
    const msg = await recoverOnStart(r);
    expect(r.get("A")).toMatchObject({ status: "interrupted" });
    expect(r.get("A")?.pending).toBeUndefined();
    expect(r.get("B")?.status).toBe("interrupted");
    expect(r.get("C")?.status).toBe("idle");
    expect(msg).toContain("Прерваны");
    expect(msg).toContain("A (ждал разрешения на Bash: rm -rf build)");
    expect(msg).toContain("B (работал)");
    expect(msg).toContain("продолжи");
  });

  it("returns nothing when there was nothing in flight", async () => {
    const r = await reg(rec("C"));
    expect(await recoverOnStart(r)).toBeUndefined();
  });

  it("drops stale terminal-session records instead of reporting them", async () => {
    const r = await reg(rec("T", { origin: "terminal", status: "waiting", pending: { id: "p", kind: "permission", toolName: "Bash", summary: "x", tgMessageIds: [], createdAt: 1, dedupeKey: "k", rounds: 0 } }));
    expect(await recoverOnStart(r)).toBeUndefined();
    expect(r.get("T")?.pending).toBeUndefined();
  });
});
