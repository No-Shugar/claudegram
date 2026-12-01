import type { BotState } from "./bot-state.js";
import { exhaustedReset, type LimitInfo } from "./limit.js";

const hm = (ms: number) => new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
const AT = /^\s*в\s+(\d{1,2})[:.](\d{2})\s+([\s\S]+)$/i;

type ScheduleDeps = { state: BotState; limit(): Promise<LimitInfo | undefined>; now?: () => number };

/**
 * /later: «в HH:MM задача» → at that time (tomorrow if already past); otherwise one minute after the reset of
 * the window that is used up. Never waits for nothing: limit not used up, or unknown → asks the owner.
 */
export function makeScheduleLater(d: ScheduleDeps) {
  return async (session: string, text: string): Promise<string> => {
    const now = (d.now ?? Date.now)();
    const m = AT.exec(text);
    if (m) {
      const t = new Date(now);
      t.setHours(Number(m[1]), Number(m[2]), 0, 0);
      if (t.getTime() <= now) t.setDate(t.getDate() + 1);
      await d.state.addLater({ session, text: m[3].trim(), at: t.getTime() });
      return `⏰ ${session}: отправлю в ${hm(t.getTime())}.`;
    }
    const l = await d.limit();
    // the limit file (fresh while a terminal is open), else what a bot session learned when it hit the limit
    const learned = d.state.limitReset();
    const reset = exhaustedReset(l, now) ?? (learned && learned > now ? learned : undefined);
    if (reset) {
      const when = reset + 60_000;
      await d.state.addLater({ session, text, at: when });
      return `⏰ ${session}: лимит исчерпан — отправлю в ${hm(when)}, после сброса.`;
    }
    if (l?.fiveHour || l?.sevenDay) {
      const pct = Math.round(Math.max(l.fiveHour?.pct ?? 0, l.sevenDay?.pct ?? 0));
      return `Лимит не исчерпан (${pct}%) — можно отправить сейчас: просто напиши задачу. Или ко времени: /later в 19:30 задача`;
    }
    return "Не знаю, когда сброс лимита (нет данных). Скажи время: /later в 19:30 задача";
  };
}

type DueDeps = { state: BotState; deliver(session: string, text: string): Promise<void>; say(text: string): Promise<void>; now?: () => number };

/**
 * Send every due /later task once. An item is claimed before sending and removed after, so a crash in between is
 * reported («не уверен, ушла ли») on the next run — never resent, never lost silently.
 */
export async function runDueLater(d: DueDeps): Promise<void> {
  for (const lost of await d.state.takeUnfinished()) {
    await d.say(`⚠️ ${lost.session}: бот перезапускался, когда отправлял отложенную задачу — не уверен, ушла ли она. Проверь и при необходимости повтори.\nЗадача была: ${lost.text}`).catch(() => undefined);
  }
  for (const item of await d.state.takeDueLater((d.now ?? Date.now)())) {
    try {
      await d.deliver(item.session, item.text);
      await d.say(`▶️ ${item.session}: отправил отложенную задачу.`);
    } catch (e) {
      await d.say(`⚠️ ${item.session}: отложенную задачу не отправил — ${(e as Error).message}\nЗадача была: ${item.text}`).catch(() => undefined);
    } finally {
      await d.state.finishLater(item.id);
    }
  }
}

/** Checks once now (overdue items after a restart) and then every minute. Returns a stop function. */
export function startLaterTimer(d: DueDeps, everyMs = 60_000): () => void {
  const tick = () => void runDueLater(d).catch(() => undefined);
  tick();
  const t = setInterval(tick, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
