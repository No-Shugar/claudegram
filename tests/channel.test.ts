import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createChannel } from "../src/channel.js";

type Call = { path: string; body: any; secret: string };

/** A fake bridge: answers polls from a script of responses, records every call. */
function fakeBridge(polls: any[]) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init: any) => {
    const path = new URL(url).pathname;
    calls.push({ path, body: JSON.parse(init.body), secret: init.headers["x-bridge-secret"] });
    if (path === "/channel/poll") {
      const next = polls.shift();
      if (next instanceof Error) throw next;
      if (!next) return new Promise<Response>((r) => setTimeout(() => r(new Response(JSON.stringify({ messages: [] }))), 20));
      return new Response(JSON.stringify(next));
    }
    return new Response("", { status: 200 });
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

async function connect(o: { env?: Record<string, string | undefined>; polls?: any[]; ppid?: number } = {}) {
  const bridge = fakeBridge(o.polls ?? []);
  const ch = createChannel({
    env: { CLAUDE_CODE_SESSION_ID: "s1", CLAUDE_PID: "77", ...o.env },
    cwd: "E:\\atlas",
    ppid: o.ppid ?? 1,
    startedAt: 555,
    fetch: bridge.fetch,
    readSecret: () => "sek",
    pollWaitMs: 50,
    backoffMs: [5, 20],
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  const got: any[] = [];
  client.fallbackNotificationHandler = async (n) => void got.push(n);
  await Promise.all([ch.server.connect(a), client.connect(b)]);
  return { ch, client, got, bridge };
}

describe("channel server (inside a cg window)", () => {
  it("declares itself a Claude Code channel with a reply tool", async () => {
    const { ch, client } = await connect();
    expect(client.getServerCapabilities()?.experimental?.["claude/channel"]).toEqual({});
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["reply"]);
    ch.stop();
  });

  it("a message from Telegram becomes one channel event in the window, photo paths included", async () => {
    const { ch, got, bridge } = await connect({ polls: [{ messages: [{ text: "глянь", images: ["E:\\inbox\\1.jpg"] }], session_id: "s1" }] });
    ch.start();
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toMatchObject({ method: "notifications/claude/channel", params: { meta: { from: "telegram" } } });
    expect(got[0].params.content).toContain("глянь");
    expect(got[0].params.content).toContain("E:\\inbox\\1.jpg");
    expect(bridge.calls[0]).toMatchObject({ path: "/channel/poll", secret: "sek", body: { session_id: "s1", claude_pid: 77, cwd: "E:\\atlas", started_at: 555 } });
    ch.stop();
  });

  it("reply sends the text to the bridge for the window's current session", async () => {
    const { ch, client, bridge } = await connect({ polls: [{ messages: [], session_id: "s2" }] });
    ch.start(); // the bridge says the window is on s2 now (after /clear)
    await vi.waitFor(() => expect(bridge.calls.length).toBeGreaterThan(1));
    const r = await client.callTool({ name: "reply", arguments: { text: "готово" } });
    expect(r.isError).toBeFalsy();
    expect(bridge.calls.find((c) => c.path === "/channel/reply")).toMatchObject({ secret: "sek", body: { session_id: "s2", claude_pid: 77, text: "готово" } });
    ch.stop();
  });

  it("keeps polling after the bot was down (daemon restart): the next message still arrives", async () => {
    const { ch, got } = await connect({ polls: [new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), { messages: [{ text: "снова", images: [] }], session_id: "s1" }] });
    ch.start();
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0].params.content).toContain("снова");
    ch.stop();
  });

  it("seen live: a window opened by the owner gives no CLAUDE_PID — the server's parent (that Claude) is used", async () => {
    const { ch, bridge } = await connect({ env: { CLAUDE_PID: undefined }, ppid: 4321 });
    ch.start();
    await vi.waitFor(() => expect(bridge.calls.length).toBeGreaterThan(0));
    expect(bridge.calls[0].body).toMatchObject({ session_id: "s1", claude_pid: 4321 });
    ch.stop();
  });

  it("a message the window could not take is sent back to Telegram as not delivered — never lost silently", async () => {
    const { ch, client, bridge } = await connect({ polls: [{ messages: [{ text: "важное", images: [] }], session_id: "s1" }] });
    await client.close(); // the window went away: the notification cannot be sent
    ch.start();
    await vi.waitFor(() => expect(bridge.calls.some((c) => c.path === "/channel/reply")).toBe(true));
    const back = bridge.calls.find((c) => c.path === "/channel/reply")!;
    expect(back.body.text).toMatch(/не дошло/i);
    expect(back.body.text).toContain("важное");
    ch.stop();
  });

  it("when the window closes it tells the bot at once (the bot must not call a closed window live for a minute)", async () => {
    const { ch, bridge } = await connect();
    await ch.bye();
    expect(bridge.calls.find((c) => c.path === "/channel/bye")).toMatchObject({ secret: "sek", body: { session_id: "s1", claude_pid: 77 } });
    ch.stop();
  });

  it("outside a Claude Code window (no session id) it never calls the bot", async () => {
    const { ch, bridge } = await connect({ env: { CLAUDE_CODE_SESSION_ID: undefined } });
    ch.start();
    await new Promise((r) => setTimeout(r, 60));
    expect(bridge.calls).toEqual([]);
    ch.stop();
  });
});
