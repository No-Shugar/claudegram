import { escapeHtml } from "./format.js";
import type { SessionRecord } from "./registry.js";

const STATUS: Record<string, string> = {
  working: "🟢 работаю", waiting: "⏸ жду ответа", idle: "✅ готово", error: "⚠️ ошибка",
  stopped: "⏹ остановлена", limit: "⛔ лимит Pro", interrupted: "⏸ прервана",
};
const THROTTLE_MS = 5000;

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const time = () => new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });

/** Status card as Telegram HTML text (the fallback that always works). */
export function renderCard(r: SessionRecord, lastAction: string): string {
  const where = `${cut(r.name, 80)}${r.origin === "terminal" ? " (терминал)" : ""}`;
  return [
    `<b>${escapeHtml(where)}</b>`,
    `Статус: ${escapeHtml(STATUS[r.status] ?? r.status)}`,
    `Последнее: ${escapeHtml(cut(lastAction, 300))}`,
    `⏸ Ждёт ответа: ${r.pending || r.status === "waiting" ? "да" : "нет"}        ${time()}`,
  ].join("\n");
}

/** Self-contained widget (Bot API 10.4). Renders chat_data with textContent only. */
export function renderWidgetHtml(): string {
  return `<div style="font:14px system-ui;padding:8px;line-height:1.4"><b id=n></b><div id=s></div><div id=a></div><div id=w></div></div>
<script>
const W=window.TelegramWidget,$=i=>document.getElementById(i);
function r(){let d={};try{d=JSON.parse(W.chatData||"{}")}catch(e){}
$("n").textContent=d.n||"";$("s").textContent="Статус: "+(d.s||"—");$("a").textContent="Последнее: "+(d.a||"—");$("w").textContent="⏸ Ждёт ответа: "+(d.w?"да":"нет");}
W.onEvent("chatDataChanged",r);r();W.ready&&W.ready();
</script>`;
}

function chatData(r: SessionRecord, lastAction: string): string {
  const d = { n: cut(r.name, 80), s: STATUS[r.status] ?? r.status, a: cut(lastAction, 200), w: Boolean(r.pending || r.status === "waiting") };
  return JSON.stringify(d).slice(0, 1024);
}

export type CardApi = {
  sendText(html: string): Promise<number>;
  editText(messageId: number, html: string): Promise<void>;
  sendWidget(html: string, chatData: string): Promise<number>;
  editWidget(messageId: number, chatData: string): Promise<void>;
};

type State = { msgId?: number; widget: boolean; lastSent: number; timer?: NodeJS.Timeout; latest?: { r: SessionRecord; action: string } };

/** One live status card per session, edited in place, at most once per 5 s. */
export class Cards {
  private s = new Map<string, State>();
  /** undefined = not tried yet; false after Telegram refused widgets (until restart). */
  private widgetsOk: boolean | undefined;

  constructor(private readonly api: CardApi, private readonly saveId: (name: string, id: number) => Promise<void>) {}

  async update(r: SessionRecord, lastAction: string): Promise<void> {
    const k = r.name.toLowerCase();
    const st = this.s.get(k) ?? { widget: false, lastSent: 0 };
    this.s.set(k, st);
    st.latest = { r, action: lastAction };
    if (st.msgId === undefined || Date.now() - st.lastSent >= THROTTLE_MS) return this.flush(k);
    if (!st.timer) st.timer = setTimeout(() => void this.flush(k), THROTTLE_MS - (Date.now() - st.lastSent));
  }

  private async flush(k: string): Promise<void> {
    const st = this.s.get(k);
    if (!st?.latest) return;
    clearTimeout(st.timer);
    st.timer = undefined;
    const { r, action } = st.latest;
    st.latest = undefined;
    st.lastSent = Date.now();
    try {
      if (st.msgId !== undefined) {
        try {
          if (st.widget) await this.api.editWidget(st.msgId, chatData(r, action));
          else await this.api.editText(st.msgId, renderCard(r, action));
          return;
        } catch (e) {
          if (/not modified/i.test(String((e as Error).message))) return;
          st.msgId = undefined; // old card gone or uneditable → send a fresh one
        }
      }
      if (this.widgetsOk !== false) {
        try {
          st.msgId = await this.api.sendWidget(renderWidgetHtml(), chatData(r, action));
          st.widget = true;
          this.widgetsOk = true;
          await this.saveId(r.name, st.msgId);
          return;
        } catch {
          this.widgetsOk = false;
        }
      }
      st.widget = false;
      st.msgId = await this.api.sendText(renderCard(r, action));
      await this.saveId(r.name, st.msgId);
    } catch {
      // a status card must never break the session; next update retries
    }
  }
}
