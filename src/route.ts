import { parseIntent, type Intent, type LlmCall } from "./llm.js";
import { titleOf, type DiskSession, type Picks } from "./picks.js";
import type { Registry } from "./registry.js";

export type Inbound = { text: string; replyToMsgId?: number; images: string[]; fromVoice: boolean };

export type Route =
  | { to: "answer"; session: string }
  | { to: "message"; session: string }
  /** Chat mode: the current session gets the message as is (text / voice / photo). */
  | { to: "session"; session: string }
  /** A bare number right after a shown list: enter that session (like /use N), nothing is sent to it. */
  | { to: "enter"; pick: number }
  | { to: "intent"; intent: Intent; found?: DiskSession }
  /** disk + intent: same-titled sessions on disk — shown numbered; a number then runs `intent` there. */
  | { to: "clarify"; candidates: string[]; disk?: DiskSession[]; intent?: Intent }
  /** A Telegram reply to an older message while the session now waits on a different request. */
  | { to: "stale"; session: string };

export type FindSessions = (q: string) => Promise<DiskSession[]>;

// «2», «2.», «2) …», «2. Atlas info.md — 28.11, 09:30» — a number copied or typed from a numbered list.
const LEADING_NUMBER = /^\s*(\d{1,2})\s*[.)]?(\s|$)/;

const openFound = (s: DiskSession, intent: Intent): Route => ({ to: "intent", intent: { ...intent, intent: "open", session: titleOf(s), pick: undefined }, found: s });

// A bare yes/no-style reply: it answers something, it is not a command.
const BARE_REPLY = /^\s*(да|нет|ок|окей|ok|\+|-|давай|можно|не надо|не)\s*[.!]*\s*$/i;

const lc = (s: string) => s.trim().toLowerCase();

/** Decide where an inbound owner message goes. Never guesses between sessions: ambiguity → clarify. */
export async function route(i: Inbound, reg: Registry, llm: LlmCall, findSessions: FindSessions, picks?: Picks, current?: string): Promise<Route> {
  // «right after a list» holds for the very next owner message only, whatever it is
  const justListed = picks?.takeLast() ?? false;

  // 1. Telegram reply to one of a session's messages.
  if (i.replyToMsgId !== undefined) {
    const r = reg.byTgMessage(i.replyToMsgId);
    if (r) {
      if (!r.pending) return { to: "message", session: r.name };
      // Bind the answer to the exact request the owner replied to, not to "whatever is pending now".
      return r.pending.tgMessageIds.includes(i.replyToMsgId) ? { to: "answer", session: r.name } : { to: "stale", session: r.name };
    }
  }

  // 0. Seen live 30.11: «1» right after /sessions went into the current session / to the model. A message that is
  // only a number, sent right after a list (nothing else shown since), picks from that list. A «which one?» list
  // with a waiting request is handled below (1b), it runs that request.
  const bare = /^\s*(\d{1,2})\s*[.)]?\s*$/.exec(i.text);
  if (bare && justListed && !picks!.pendingIntent() && picks!.get(Number(bare[1]))) return { to: "enter", pick: Number(bare[1]) };

  // 1a. Chat mode: in a session, everything goes there — its own pending request is answered, anything else is
  // a message to it. No model guesses; other sessions' requests are answered only by replying to their message.
  const cur = current ? reg.get(current) : undefined;
  if (cur) return cur.pending ? { to: "answer", session: cur.name } : { to: "session", session: cur.name };

  // 1b. A number answering «which one?» — run the request that asked, in the chosen session.
  const asked = picks?.pendingIntent();
  const num = LEADING_NUMBER.exec(i.text);
  if (asked && num) {
    const s = picks!.get(Number(num[1]));
    if (s) {
      picks!.clear();
      return openFound(s, asked);
    }
  }

  const waiting = reg.waiting();

  // 2. A waiting session named in the text.
  const named = waiting.filter((r) => lc(i.text).includes(lc(r.name)));
  if (named.length === 1) return { to: "answer", session: named[0].name };

  // 3. Bare reply: only unambiguous with exactly one waiting session.
  if (BARE_REPLY.test(i.text)) {
    if (waiting.length === 1) return { to: "answer", session: waiting[0].name };
    if (waiting.length > 1) return { to: "clarify", candidates: waiting.map((r) => r.name) };
  }

  // 4. Free text: understand the intent.
  const intent = await parseIntent(llm, i.text, reg.all().map((r) => r.name));

  // Seen live: the model put the list number into `session` ("2"). A bare number is never a session name.
  if ((intent.intent === "open" || intent.intent === "message") && intent.pick === undefined && intent.session && /^\s*\d{1,2}\s*$/.test(intent.session)) {
    intent.pick = Number(intent.session);
    delete intent.session;
  }

  // «посмотри во второй» after a shown list: the model only says WHICH number; the list says which session.
  if ((intent.intent === "open" || intent.intent === "message") && intent.pick !== undefined) {
    const s = picks?.get(intent.pick);
    if (s) return openFound(s, intent);
    return { to: "clarify", candidates: [] };
  }

  if ((intent.intent === "message" || intent.intent === "unknown") && !intent.session) {
    if (waiting.length === 1) return { to: "answer", session: waiting[0].name };
    if (waiting.length > 1) return { to: "clarify", candidates: waiting.map((r) => r.name) };
    return { to: "intent", intent };
  }

  if ((intent.intent === "open" || intent.intent === "message") && intent.session) {
    const q = lc(intent.session);
    // A piece of a name only counts if it means something: «2» must not pick «claudegram-2».
    const partOk = q.length >= 3 && !/^\d+$/.test(q);
    const partial = partOk ? reg.all().filter((r) => lc(r.name).includes(q)) : [];
    const known = reg.get(intent.session) ?? (partial.length === 1 ? partial[0] : undefined);
    if (known) {
      if (intent.intent === "message" && known.pending) {
        // The model's guess must not pick WHICH pending request gets answered: with several waiting
        // and no reply/literal name (step 1–2), ask instead.
        if (waiting.length > 1) return { to: "clarify", candidates: waiting.map((r) => r.name) };
        return { to: "answer", session: known.name };
      }
      if (intent.intent === "message") return { to: "message", session: known.name };
      return { to: "intent", intent: { ...intent, session: known.name } };
    }
    const onDisk = (await findSessions(intent.session).catch(() => []))
      .filter((s) => lc(s.customTitle || s.summary || "").includes(q))
      .sort((a, b) => b.lastModified - a.lastModified);
    if (onDisk.length === 1) return openFound(onDisk[0], intent);
    return { to: "clarify", candidates: onDisk.map(titleOf), ...(onDisk.length ? { disk: onDisk, intent } : {}) };
  }

  return { to: "intent", intent };
}
