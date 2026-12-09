import { describe, expect, it } from "vitest";
import { Channels } from "../src/channels.js";

const win = (over: Partial<{ sid: string; pid: number; cwd: string }> = {}) => ({ sid: "s1", pid: 100, cwd: "E:\\atlas", ...over });

describe("channels: a window that says it closed", () => {
  it("is gone at once (not a minute later); what waited for it is reported by the next sweep", async () => {
    const ch = new Channels();
    await ch.poll(win(), 1);
    expect(ch.push("s1", { text: "a", images: [] })).toBe(true); // queued between polls
    expect(ch.closed(100, "s1")).toBe(true);
    expect(ch.liveFor("s1")).toBe(false);
    expect(ch.windows()).toEqual([]);
    expect(ch.sweep()).toEqual([{ sid: "s1", messages: [{ text: "a", images: [] }] }]);
  });

  it("closed while its long poll waits: the poll ends, the window is not live", async () => {
    const ch = new Channels();
    const pending = ch.poll(win(), 5_000);
    expect(ch.closed(100, "s1")).toBe(true);
    expect(await pending).toEqual([]);
    expect(ch.liveFor("s1")).toBe(false);
  });

  it("a poll of that window still in flight when it said bye does not bring it back", async () => {
    const ch = new Channels();
    await ch.poll(win(), 1);
    ch.closed(100, "s1");
    expect(await ch.poll(win(), 1)).toEqual([]);
    expect(ch.liveFor("s1")).toBe(false);
    // a new window (another pid) on the session is live as usual
    await ch.poll(win({ pid: 200 }), 1);
    expect(ch.liveFor("s1")).toBe(true);
  });

  it("the same Claude polling again later (its channel server restarted, e.g. /mcp) is live again", async () => {
    let now = 1_000_000;
    const ch = new Channels(() => now);
    await ch.poll(win(), 1);
    ch.closed(100, "s1");
    now += 31_000;
    await ch.poll(win(), 1);
    expect(ch.liveFor("s1")).toBe(true);
  });

  it("bye from a window the bot does not know yet (bot restarted, or swept) still keeps its late poll out", async () => {
    const ch = new Channels();
    expect(ch.closed(100, "s1")).toBe(false);
    expect(ch.isGone(100)).toBe(true);
    await ch.poll(win(), 1);
    expect(ch.liveFor("s1")).toBe(false);
  });

  it("a poll after bye waits out its time (no tight loop of instant empty answers)", async () => {
    const ch = new Channels();
    ch.closed(100, "s1");
    const t = Date.now();
    await ch.poll(win(), 150);
    expect(Date.now() - t).toBeGreaterThanOrEqual(120);
  });

  it("only the window's own pid can close it (another window on the session keeps it)", async () => {
    const ch = new Channels();
    await ch.poll(win(), 1);
    expect(ch.closed(999, "s1")).toBe(false);
    expect(ch.liveFor("s1")).toBe(true);
  });
});

describe("channels: windows started with cg", () => {
  it("a message for a window that is polling reaches that poll at once", async () => {
    const ch = new Channels();
    const got = ch.poll(win(), 5_000);
    expect(ch.push("s1", { text: "привет", images: [] })).toBe(true);
    expect(await got).toEqual([{ text: "привет", images: [] }]);
  });

  it("a message that arrives between two polls is kept for the next poll", async () => {
    const ch = new Channels();
    await ch.poll(win(), 1); // polled once, now between polls
    expect(ch.push("s1", { text: "a", images: [] })).toBe(true);
    expect(await ch.poll(win(), 5_000)).toEqual([{ text: "a", images: [] }]);
  });

  it("no window for the session, or one silent over a minute: push refuses (the caller falls back)", async () => {
    let now = 1_000_000;
    const ch = new Channels(() => now);
    expect(ch.push("s1", { text: "a", images: [] })).toBe(false);
    await ch.poll(win(), 1);
    now += 61_000;
    expect(ch.liveFor("s1")).toBe(false);
    expect(ch.push("s1", { text: "a", images: [] })).toBe(false);
  });

  it("an empty poll ends after its wait with nothing", async () => {
    const ch = new Channels();
    expect(await ch.poll(win(), 20)).toEqual([]);
    expect(ch.liveFor("s1")).toBe(true);
  });

  it("two windows on one session: the newer poller gets the message, the older poll ends empty", async () => {
    const ch = new Channels();
    const older = ch.poll(win({ pid: 100 }), 5_000);
    const newer = ch.poll(win({ pid: 200 }), 5_000);
    expect(await older).toEqual([]);
    ch.push("s1", { text: "x", images: [] });
    expect(await newer).toEqual([{ text: "x", images: [] }]);
  });

  it("the window's session changed (/clear, /resume): rebind by its Claude pid moves the channel", async () => {
    const ch = new Channels();
    const waiting = ch.poll(win({ sid: "old", pid: 100 }), 5_000);
    ch.rebind(100, "new");
    expect(ch.liveFor("old")).toBe(false);
    expect(ch.liveFor("new")).toBe(true);
    ch.push("new", { text: "y", images: [] });
    expect(await waiting).toEqual([{ text: "y", images: [] }]);
  });

  it("after a rebind the window still polls with its old session id: resolveSid gives the new one", async () => {
    const ch = new Channels();
    await ch.poll(win({ sid: "old", pid: 100 }), 1);
    ch.rebind(100, "new");
    expect(ch.resolveSid(100, "old")).toBe("new");
    expect(ch.resolveSid(555, "other")).toBe("other");
  });

  it("rebind never moves a dead window's channel (its pid may now belong to another process)", async () => {
    let now = 1_000_000;
    const ch = new Channels(() => now);
    await ch.poll(win({ sid: "old", pid: 100 }), 1);
    now += 61_000;
    expect(ch.rebind(100, "plain-window")).toBe(false);
    expect(ch.liveFor("plain-window")).toBe(false);
  });

  it("rebind says whether it moved something (for the log)", async () => {
    const ch = new Channels();
    await ch.poll(win({ sid: "old", pid: 100 }), 1);
    expect(ch.rebind(100, "new")).toBe(true);
    expect(ch.rebind(100, "new")).toBe(false);
  });

  it("a button from a list shown before /clear carries the old id: current() follows the window to its new session", async () => {
    const ch = new Channels();
    await ch.poll(win({ sid: "old", pid: 100 }), 1);
    ch.rebind(100, "mid");
    ch.rebind(100, "new");
    expect(ch.current("old")).toBe("new");
    expect(ch.current("mid")).toBe("new");
    expect(ch.current("unknown")).toBe("unknown");
  });

  it("a window that says when it started keeps that time across a bot restart (a fresh Channels)", async () => {
    const ch = new Channels(() => 9_000_000);
    await ch.poll({ ...win({ sid: "a", pid: 1 }), startedAt: 1_234_000 }, 1);
    expect(ch.windows()[0].since).toBe(1_234_000);
  });

  it("windows() tells when each window was first seen (to tell same-folder windows apart)", async () => {
    let now = 1_000_000;
    const ch = new Channels(() => now);
    await ch.poll(win({ sid: "a", pid: 1 }), 1);
    now += 5_000;
    await ch.poll(win({ sid: "a", pid: 1 }), 1);
    expect(ch.windows()[0].since).toBe(1_000_000);
  });

  it("a window that took a message but shows no sign of life for 5 min is reported once; any sign of life clears it", async () => {
    let now = 1_000_000;
    const ch = new Channels(() => now);
    await ch.poll(win({ sid: "a", pid: 1 }), 1);
    await ch.poll(win({ sid: "b", pid: 2 }), 1);
    ch.sent("a");
    ch.sent("b");
    now += 60_000;
    ch.heard("b"); // b answered (reply, or a hook: permission, end of turn)
    expect(ch.silent(300_000)).toEqual([]);
    now += 241_000;
    // a long poll keeps the window "live": that is not a sign that Claude saw the message
    await ch.poll(win({ sid: "a", pid: 1 }), 1);
    expect(ch.silent(300_000)).toEqual(["a"]);
    expect(ch.silent(300_000)).toEqual([]); // once
  });

  it("the silence watch follows the window to its new session (/clear)", async () => {
    let now = 1_000_000;
    const ch = new Channels(() => now);
    await ch.poll(win({ sid: "a", pid: 1 }), 1);
    ch.sent("a");
    ch.rebind(1, "a2");
    ch.heard("a2");
    now += 400_000;
    await ch.poll(win({ sid: "a2", pid: 1 }), 1);
    expect(ch.silent(300_000)).toEqual([]);
  });

  it("rebind for an unknown pid changes nothing", async () => {
    const ch = new Channels();
    await ch.poll(win(), 1);
    ch.rebind(999, "other");
    expect(ch.liveFor("s1")).toBe(true);
    expect(ch.liveFor("other")).toBe(false);
  });

  it("a window that died with messages still queued gives them back on sweep (never lost silently)", async () => {
    let now = 1_000_000;
    const ch = new Channels(() => now);
    await ch.poll(win(), 1);
    ch.push("s1", { text: "lost?", images: [] });
    now += 61_000;
    expect(ch.sweep()).toEqual([{ sid: "s1", messages: [{ text: "lost?", images: [] }] }]);
    expect(ch.sweep()).toEqual([]);
    expect(ch.liveFor("s1")).toBe(false);
  });

  it("windows() lists the live ones with their folder", async () => {
    const ch = new Channels();
    await ch.poll(win({ sid: "a", pid: 1, cwd: "E:\\a" }), 1);
    expect(ch.windows()).toMatchObject([{ sid: "a", pid: 1, cwd: "E:\\a" }]);
  });
});
