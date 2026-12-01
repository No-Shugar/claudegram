import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord } from "../src/registry.js";
import { Cards, renderCard, renderWidgetHtml } from "../src/widget.js";

const rec = (over: Partial<SessionRecord> = {}): SessionRecord => ({ name: "atlas", cwd: "E:\\a", origin: "bot", status: "working", queue: [], tgMessageIds: [], updatedAt: 1, ...over });

afterEach(() => vi.useRealTimers());

describe("renderCard", () => {
  it("stays within Telegram limits for huge names and actions", () => {
    const text = renderCard(rec({ name: "x".repeat(200) }), "y".repeat(2000));
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain("…");
  });

  it("shows waiting state", () => {
    expect(renderCard(rec({ status: "waiting" }), "ждёт разрешения: Bash")).toContain("⏸ Ждёт ответа: да");
    expect(renderCard(rec({ status: "working" }), "Bash")).toContain("⏸ Ждёт ответа: нет");
  });

  it("escapes HTML from tool names / actions", () => {
    expect(renderCard(rec(), "<b>x</b>")).not.toContain("<b>x</b>");
  });

  it("widget html fits the 32 KB / 4 KB-compressed limits and uses textContent", () => {
    const html = renderWidgetHtml();
    expect(Buffer.byteLength(html)).toBeLessThanOrEqual(32768);
    expect(gzipSync(html, { level: 9 }).length).toBeLessThanOrEqual(4096);
    expect(html).not.toContain("innerHTML");
  });
});

describe("Cards", () => {
  function make(widgetFails = true) {
    const api = {
      sendText: vi.fn(async () => 500),
      editText: vi.fn(async () => {}),
      sendWidget: vi.fn(async () => { if (widgetFails) throw new Error("Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED"); return 600; }),
      editWidget: vi.fn(async () => {}),
    };
    const saved: Record<string, number> = {};
    const cards = new Cards(api, async (name, id) => { saved[name] = id; });
    return { api, cards, saved };
  }

  it("throttles to one API call per 5 s per session, then sends the latest state", async () => {
    vi.useFakeTimers();
    const { api, cards } = make();
    for (let k = 0; k < 10; k++) await cards.update(rec(), `шаг ${k}`);
    expect(api.sendText).toHaveBeenCalledTimes(1);
    expect(api.editText).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.editText).toHaveBeenCalledTimes(1);
    expect((api.editText.mock.calls[0] as any)[1]).toContain("шаг 9");
  });

  it("falls back to text after a widget refusal and does not retry widgets", async () => {
    const { api, cards, saved } = make(true);
    await cards.update(rec(), "a");
    await cards.update(rec({ name: "b" }), "a");
    expect(api.sendWidget).toHaveBeenCalledTimes(1);
    expect(api.sendText).toHaveBeenCalledTimes(2);
    expect(saved.atlas).toBe(500);
  });

  it("uses widgets when Telegram accepts them", async () => {
    const { api, cards, saved } = make(false);
    await cards.update(rec(), "a");
    expect(api.sendText).not.toHaveBeenCalled();
    expect(saved.atlas).toBe(600);
  });

  it("re-sends the card if editing the old one fails", async () => {
    vi.useFakeTimers();
    const { api, cards } = make();
    await cards.update(rec(), "a");
    api.editText.mockRejectedValueOnce(new Error("Bad Request: message to edit not found"));
    await vi.advanceTimersByTimeAsync(5000);
    await cards.update(rec(), "b");
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.sendText).toHaveBeenCalledTimes(2);
  });
});
