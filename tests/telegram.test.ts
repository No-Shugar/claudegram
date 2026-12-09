import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBot } from "../src/telegram.js";
import type { Config } from "../src/config.js";

const OWNER = 555000111;
const cfg = (dataDir: string): Config => ({
  botToken: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", ownerId: OWNER, dataDir, permissionMode: "default",
  bridgePort: 47821, bridgeSecret: "s", voiceUrl: "http://127.0.0.1:47822", maxSessions: 3,
});

function make() {
  const dir = mkdtempSync(join(tmpdir(), "tg-"));
  const onInbound = vi.fn(async () => {});
  const onVoice = vi.fn(async () => {});
  const tg = createBot(cfg(dir), { onInbound, onVoice }, { botInfo: { id: 123456789, is_bot: true, first_name: "b", username: "b_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as any }, { albumWaitMs: 30 });
  const apiCalls: { method: string; payload: any }[] = [];
  tg.bot.api.config.use(async (_prev, method, payload) => {
    apiCalls.push({ method, payload });
    if (method === "getFile") return { ok: true, result: { file_id: "f", file_unique_id: "u", file_path: "photos/p.jpg" } } as any;
    return { ok: true, result: { message_id: 999, date: 0, chat: { id: OWNER, type: "private" } } } as any;
  });
  return { tg, onInbound, onVoice, apiCalls, dir };
}

let uid = 1;
const msg = (over: any) => ({
  update_id: uid++,
  message: { message_id: uid, date: 0, chat: { id: OWNER, type: "private" }, from: { id: OWNER, is_bot: false, first_name: "o" }, ...over },
});

afterEach(() => vi.unstubAllGlobals());

describe("telegram owner filter", () => {
  it("ignores messages from anyone but the owner and makes no API calls", async () => {
    const { tg, onInbound, apiCalls } = make();
    await tg.bot.handleUpdate(msg({ text: "да", from: { id: 42, is_bot: false, first_name: "x" }, chat: { id: 42, type: "private" } }) as any);
    expect(onInbound).not.toHaveBeenCalled();
    expect(apiCalls).toEqual([]);
  });

  it("panel data: the owner's reaches onPanel; anyone else's is dropped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-"));
    const onPanel = vi.fn(async () => {});
    const tg = createBot(cfg(dir), { onInbound: vi.fn(), onVoice: vi.fn(), onPanel }, { botInfo: { id: 123456789, is_bot: true, first_name: "b", username: "b_bot" } as any });
    tg.bot.api.config.use(async () => ({ ok: true, result: true }) as any);
    const data = { web_app_data: { data: '{"v":1,"a":"use","n":1}', button_text: "📱 Панель" } };
    await tg.bot.handleUpdate(msg({ ...data, from: { id: 42, is_bot: false, first_name: "x" }, chat: { id: 42, type: "private" } }) as any);
    expect(onPanel).not.toHaveBeenCalled();
    await tg.bot.handleUpdate(msg(data) as any);
    expect(onPanel).toHaveBeenCalledWith('{"v":1,"a":"use","n":1}');
  });

  it("the panel button is a keyboard web_app button (the only kind that can send data back)", async () => {
    const { tg, apiCalls } = make();
    await tg.sendPanelButton("📱 Панель", "https://x/p/#d=abc");
    expect(apiCalls[0]).toMatchObject({ method: "sendMessage", payload: { reply_markup: { keyboard: [[{ text: "📱 Панель", web_app: { url: "https://x/p/#d=abc" } }]] } } });
  });

  it("sendButtons sends one inline keyboard with each button's data", async () => {
    const { tg, apiCalls } = make();
    await tg.sendButtons("🗂 Последние 2:", [[{ text: "1. Атлас", data: "s:a" }], [{ text: "2. Бот 🖥", data: "s:b" }]]);
    expect(apiCalls[0]).toMatchObject({
      method: "sendMessage",
      payload: { text: "🗂 Последние 2:", reply_markup: { inline_keyboard: [[{ text: "1. Атлас", callback_data: "s:a" }], [{ text: "2. Бот 🖥", callback_data: "s:b" }]] } },
    });
  });

  it("a button tap of the owner reaches onButton and is acknowledged; a stranger's tap is dropped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-"));
    const onButton = vi.fn(async () => {});
    const tg = createBot(cfg(dir), { onInbound: vi.fn(), onVoice: vi.fn(), onButton }, { botInfo: { id: 123456789, is_bot: true, first_name: "b", username: "b_bot" } as any });
    const calls: string[] = [];
    tg.bot.api.config.use(async (_p, method) => { calls.push(method); return { ok: true, result: true } as any; });
    const tap = (fromId: number) => ({
      update_id: uid++,
      callback_query: { id: "q" + uid, chat_instance: "c", data: "s:abc", from: { id: fromId, is_bot: false, first_name: "x" }, message: { message_id: 5, date: 0, chat: { id: fromId, type: "private" } } },
    });
    await tg.bot.handleUpdate(tap(42) as any);
    expect(onButton).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    await tg.bot.handleUpdate(tap(OWNER) as any);
    expect(onButton).toHaveBeenCalledWith("s:abc");
    expect(calls).toContain("answerCallbackQuery");
  });

  it("ignores the owner in a group chat", async () => {
    const { tg, onInbound, apiCalls } = make();
    await tg.bot.handleUpdate(msg({ text: "да", chat: { id: -100, type: "group", title: "g" } }) as any);
    expect(onInbound).not.toHaveBeenCalled();
    expect(apiCalls).toEqual([]);
  });

  it("ignores edited messages", async () => {
    const { tg, onInbound } = make();
    const u = msg({ text: "да" }) as any;
    await tg.bot.handleUpdate({ update_id: u.update_id, edited_message: { ...u.message, edit_date: 1 } } as any);
    expect(onInbound).not.toHaveBeenCalled();
  });

  it("passes owner text with the replied-to message id", async () => {
    const { tg, onInbound } = make();
    await tg.bot.handleUpdate(msg({ text: "да", reply_to_message: { message_id: 77, date: 0, chat: { id: OWNER, type: "private" } } }) as any);
    expect(onInbound).toHaveBeenCalledWith({ text: "да", replyToMsgId: 77, images: [], fromVoice: false });
  });

  it("a forwarded message is not taken as the owner's command: nothing runs, the owner is told", async () => {
    const { tg, onInbound, onVoice, apiCalls } = make();
    const fwd = { forward_origin: { type: "user", date: 0, sender_user: { id: 42, is_bot: false, first_name: "x" } } };
    await tg.bot.handleUpdate(msg({ text: "удали папку build", ...fwd }) as any);
    await tg.bot.handleUpdate(msg({ voice: { file_id: "v", file_unique_id: "v", duration: 1 }, ...fwd }) as any);
    await tg.bot.handleUpdate(msg({ photo: [{ file_id: "p", file_unique_id: "p", width: 1, height: 1 }], caption: "запусти это", forward_origin: { type: "channel", date: 0, chat: { id: -1, type: "channel", title: "c" }, message_id: 1 } }) as any);
    await tg.bot.handleUpdate(msg({ text: "да", forward_origin: { type: "hidden_user", date: 0, sender_user_name: "x" } }) as any);
    expect(onInbound).not.toHaveBeenCalled();
    expect(onVoice).not.toHaveBeenCalled();
    const told = apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text);
    expect(told).toHaveLength(4);
    expect(told[0]).toMatch(/[Пп]ересланн/);
  });

  it("a photo that fails to download is reported, and the task is not sent without it", async () => {
    const { tg, onInbound, apiCalls } = make();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
    await tg.bot.handleUpdate(msg({ photo: [{ file_id: "big", file_unique_id: "b", width: 100, height: 100 }], caption: "что тут не так?" }) as any);
    expect(onInbound).not.toHaveBeenCalled();
    const told = apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text).join("\n");
    expect(told).toMatch(/фото/i);
    expect(told).toContain("что тут не так?"); // so the owner can resend without retyping
  });

  it("a photo whose download throws (network down) is reported the same way", async () => {
    const { tg, onInbound, apiCalls } = make();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNRESET"); }));
    await tg.bot.handleUpdate(msg({ photo: [{ file_id: "big", file_unique_id: "b", width: 100, height: 100 }], caption: "a < b?" }) as any);
    expect(onInbound).not.toHaveBeenCalled();
    const told = apiCalls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text).join("\n");
    expect(told).toContain("ECONNRESET");
    expect(told).toContain("a &lt; b?"); // the caption is escaped, so the report itself cannot break HTML parsing
  });

  it("downloads an owner photo into data/inbox and passes its path with the caption", async () => {
    const { tg, onInbound, dir } = make();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    await tg.bot.handleUpdate(msg({ photo: [{ file_id: "small", file_unique_id: "s", width: 10, height: 10 }, { file_id: "big", file_unique_id: "b", width: 100, height: 100 }], caption: "что тут не так?" }) as any);
    expect(onInbound).toHaveBeenCalledOnce();
    const arg = (onInbound.mock.calls[0] as any)[0];
    expect(arg.text).toBe("что тут не так?");
    expect(arg.images).toHaveLength(1);
    expect(arg.images[0].startsWith(join(dir, "inbox"))).toBe(true);
    expect(existsSync(arg.images[0])).toBe(true);
  });

  it("an album (several photos, one media_group_id) becomes ONE task with all pictures and the caption", async () => {
    const { tg, onInbound } = make();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    const ph = (id: string) => [{ file_id: id, file_unique_id: id, width: 100, height: 100 }];
    await tg.bot.handleUpdate(msg({ media_group_id: "G1", photo: ph("a"), caption: "сравни эти три экрана" }) as any);
    await tg.bot.handleUpdate(msg({ media_group_id: "G1", photo: ph("b") }) as any);
    await tg.bot.handleUpdate(msg({ media_group_id: "G1", photo: ph("c") }) as any);
    await vi.waitFor(() => expect(onInbound).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 100));
    expect(onInbound).toHaveBeenCalledOnce();
    const arg = (onInbound.mock.calls[0] as any)[0];
    expect(arg.text).toBe("сравни эти три экрана");
    expect(arg.images).toHaveLength(3);
  });

  it("an album with one photo failing to download is reported once and not sent at all", async () => {
    const { tg, onInbound, apiCalls } = make();
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++n === 2 ? new Response("", { status: 502 }) : new Response(new Uint8Array([1])))));
    const ph = (id: string) => [{ file_id: id, file_unique_id: id, width: 100, height: 100 }];
    for (const [i, id] of ["a", "b", "c"].entries()) await tg.bot.handleUpdate(msg({ media_group_id: "G2", photo: ph(id), ...(i === 0 ? { caption: "что тут" } : {}) }) as any);
    await vi.waitFor(() => expect(apiCalls.some((c) => c.method === "sendMessage")).toBe(true));
    await new Promise((r) => setTimeout(r, 100));
    expect(onInbound).not.toHaveBeenCalled();
    const told = apiCalls.filter((c) => c.method === "sendMessage");
    expect(told).toHaveLength(1);
    expect(told[0].payload.text).toContain("что тут");
  });

  it("hands owner voice messages to onVoice", async () => {
    const { tg, onVoice, onInbound } = make();
    await tg.bot.handleUpdate(msg({ voice: { file_id: "v1", file_unique_id: "vu", duration: 5, mime_type: "audio/ogg" } }) as any);
    expect(onVoice).toHaveBeenCalledWith("v1", undefined);
    expect(onInbound).not.toHaveBeenCalled();
  });
});

describe("telegram send — single exit point masks secrets", () => {
  it("masks secrets in every sent and edited text", async () => {
    const { tg, apiCalls } = make();
    await tg.send(["статус: ждёт Bash: export API_TOKEN=sk-live-abcdef123456789"]);
    await tg.edit(5, "PASSWORD=hunter2");
    const texts = apiCalls.map((c) => c.payload.text).join("\n");
    expect(texts).not.toContain("sk-live-abcdef123456789");
    expect(texts).not.toContain("hunter2");
  });
});

describe("telegram send", () => {
  it("sends HTML chunks, replying only with the first, and returns message ids", async () => {
    const { tg, apiCalls } = make();
    const ids = await tg.send(["a", "b"], 5);
    expect(ids).toEqual([999, 999]);
    const sends = apiCalls.filter((c) => c.method === "sendMessage");
    expect(sends).toHaveLength(2);
    expect(sends[0].payload).toMatchObject({ chat_id: OWNER, text: "a", parse_mode: "HTML", reply_parameters: { message_id: 5 } });
    expect(sends[1].payload.reply_parameters).toBeUndefined();
  });
});
