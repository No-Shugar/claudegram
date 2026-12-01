import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LlmCall } from "../src/llm.js";
import { Registry } from "../src/registry.js";
import type { Inbound, Route } from "../src/route.js";
import { VoiceGate } from "../src/voice-client.js";

async function setup(opts: { transcribe?: () => Promise<string>; route?: Route; pendingKind?: "permission" | "question" } = {}) {
  const reg = new Registry(join(mkdtempSync(join(tmpdir(), "vc-")), "r.json"));
  await reg.load();
  await reg.upsert({
    name: "atlas", cwd: "E:\\a", origin: "bot", status: "waiting", queue: [], tgMessageIds: [], updatedAt: 1,
    ...(opts.pendingKind ? { pending: { id: "p", kind: opts.pendingKind, toolName: "Bash", summary: "rm logs", tgMessageIds: [5], createdAt: 1, dedupeKey: "k", rounds: 0 } } : {}),
  });
  const events: string[] = [];
  const act = vi.fn(async (r: Route, i: Inbound) => { events.push(`act:${r.to}:${i.text}`); });
  const llm: LlmCall = vi.fn(async () => ({ kind: "other" }));
  const gate = new VoiceGate({
    transcribe: opts.transcribe ?? (async () => "по atlas да, но без удаления логов"),
    reply: vi.fn(async (t: string) => { events.push(`reply:${t}`); return [1]; }),
    route: vi.fn(async () => opts.route ?? ({ to: "answer", session: "atlas" } as Route)),
    act, reg, llm,
  });
  return { gate, events, act };
}

describe("VoiceGate", () => {
  it("shows what it heard before doing anything", async () => {
    const { gate, events } = await setup({ route: { to: "message", session: "atlas" } });
    await gate.onVoice("x.ogg");
    expect(events[0]).toMatch(/^reply:🎤 Расслышал: по atlas да, но без удаления логов/);
    expect(events[1]).toBe("act:message:по atlas да, но без удаления логов");
  });

  it("does not answer a permission from voice until the owner confirms", async () => {
    const { gate, events, act } = await setup({ pendingKind: "permission" });
    await gate.onVoice("x.ogg");
    expect(act).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatch(/Понял так: .*Верно\?/s);
  });

  it("on a confirming 'да' delivers the ORIGINAL transcript as the answer", async () => {
    const { gate, act } = await setup({ pendingKind: "permission" });
    await gate.onVoice("x.ogg");
    const consumed = await gate.interceptText({ text: "да", images: [], fromVoice: false });
    expect(consumed).toBe(true);
    expect(act).toHaveBeenCalledOnce();
    expect((act.mock.calls[0] as any)[0]).toEqual({ to: "answer", session: "atlas" });
    expect((act.mock.calls[0] as any)[1].text).toBe("по atlas да, но без удаления логов");
  });

  it("refuses to apply a confirmed transcript if the pending request changed meanwhile", async () => {
    const { gate, act, events } = await setup({ pendingKind: "permission" });
    await gate.onVoice("x.ogg");
    const reg = (gate as any).d.reg;
    await reg.update("atlas", (r: any) => ({ ...r, pending: { ...r.pending, id: "другой-запрос", summary: "git push --force" } }));
    expect(await gate.interceptText({ text: "да", images: [], fromVoice: false })).toBe(true);
    expect(act).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatch(/сменился/);
  });

  it("on 'нет' discards the transcript and asks to repeat", async () => {
    const { gate, events, act } = await setup({ pendingKind: "permission" });
    await gate.onVoice("x.ogg");
    expect(await gate.interceptText({ text: "нет", images: [], fromVoice: false })).toBe(true);
    expect(act).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatch(/повтори/i);
  });

  it("with no confirmation pending, text is not intercepted", async () => {
    const { gate } = await setup();
    expect(await gate.interceptText({ text: "да", images: [], fromVoice: false })).toBe(false);
  });

  it("answers to questions (not permissions) go straight through", async () => {
    const { gate, act } = await setup({ pendingKind: "question" });
    await gate.onVoice("x.ogg");
    expect(act).toHaveBeenCalledOnce();
  });

  it("reports a transcription failure and executes nothing", async () => {
    const { gate, events, act } = await setup({ transcribe: async () => { throw new Error("ECONNREFUSED"); } });
    await gate.onVoice("x.ogg");
    expect(act).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatch(/голос не распознан/);
  });

  it("treats an empty transcript as a failure", async () => {
    const { gate, events, act } = await setup({ transcribe: async () => "  " });
    await gate.onVoice("x.ogg");
    expect(act).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatch(/голос не распознан/);
  });
});
