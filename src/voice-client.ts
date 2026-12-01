import { classifyReply } from "./approval.js";
import { escapeHtml } from "./format.js";
import type { LlmCall } from "./llm.js";
import type { Registry } from "./registry.js";
import type { Inbound, Route } from "./route.js";

/** Ask the local faster-whisper sidecar to transcribe an audio file. */
export async function transcribe(url: string, path: string, hint: string, timeoutMs = 120_000): Promise<string> {
  const res = await fetch(`${url}/transcribe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, hint }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = await res.json().then((j: any) => (typeof j?.error === "string" ? `: ${j.error}` : ""), () => "");
    throw new Error(`сервис голоса: HTTP ${res.status}${detail}`);
  }
  const j = (await res.json()) as { text?: unknown };
  return typeof j.text === "string" ? j.text : "";
}

export type VoiceDeps = {
  transcribe(path: string): Promise<string>;
  reply(text: string, replyTo?: number): Promise<number[]>;
  route(i: Inbound): Promise<Route>;
  act(r: Route, i: Inbound): Promise<void>;
  reg: Registry;
  llm: LlmCall;
};

/**
 * Voice messages: always echo the transcript first; a voice answer to a PERMISSION request
 * is held until the owner confirms the transcript (a mis-heard "да" must not approve anything).
 */
export class VoiceGate {
  private confirm?: { session: string; text: string; replyToMsgId?: number; pendingId: string };

  constructor(private readonly d: VoiceDeps) {}

  async onVoice(path: string, replyToMsgId?: number): Promise<void> {
    let text: string;
    try {
      text = (await this.d.transcribe(path)).trim();
      if (!text) throw new Error("пустая расшифровка");
    } catch (e) {
      await this.d.reply(escapeHtml(`⚠️ голос не распознан (${(e as Error).message}) — напиши текстом.`));
      return;
    }
    await this.d.reply(escapeHtml(`🎤 Расслышал: ${text}`));
    const i: Inbound = { text, replyToMsgId, images: [], fromVoice: true };
    if (await this.interceptText(i)) return;
    const r = await this.d.route(i);
    const pending = r.to === "answer" ? this.d.reg.get(r.session)?.pending : undefined;
    if (r.to === "answer" && pending?.kind === "permission") {
      this.confirm = { session: r.session, text, replyToMsgId, pendingId: pending.id };
      await this.d.reply(escapeHtml(`Понял так: «${text}» — это ответ для ${r.session}. Верно?`));
      return;
    }
    await this.d.act(r, i);
  }

  /** If a voice transcript awaits confirmation, consume this message as the confirmation. */
  async interceptText(i: Inbound): Promise<boolean> {
    const c = this.confirm;
    if (!c) return false;
    this.confirm = undefined;
    const cls = await classifyReply(this.d.llm, `подтверди расшифровку голосового: «${c.text}»`, i.text);
    if (cls.kind === "approve" && this.d.reg.get(c.session)?.pending?.id !== c.pendingId) {
      await this.d.reply(escapeHtml(`Запрос у ${c.session} уже сменился — голосовой ответ не отправляю. Посмотри новый запрос и ответь заново.`));
      return true;
    }
    if (cls.kind === "approve") {
      await this.d.act({ to: "answer", session: c.session }, { text: c.text, replyToMsgId: c.replyToMsgId, images: [], fromVoice: true });
    } else {
      await this.d.reply(escapeHtml("Ок, не отправляю. Повтори голосом или текстом."));
    }
    return true;
  }
}
