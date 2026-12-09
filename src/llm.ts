import type { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";

export type QueryFn = typeof sdkQuery;

/** One structured-output call to a small model. Throws on any failure; callers fail closed. */
export type LlmCall = (system: string, user: string, schema: Record<string, unknown>) => Promise<unknown>;

export function makeLlm(q: QueryFn, timeoutMs = 20_000): LlmCall {
  const once = attemptOnce(q, timeoutMs);
  // One retry for flaky failures (seen live: error_max_turns); a timeout is not retried.
  return async (system, user, schema) => {
    try {
      return await once(system, user, schema);
    } catch (e) {
      if (/timeout/i.test(String((e as Error).message))) throw e;
      return once(system, user, schema);
    }
  };
}

function attemptOnce(q: QueryFn, timeoutMs: number): LlmCall {
  return async (system, user, schema) => {
    const abortController = new AbortController();
    const run = (async () => {
      const it = q({
        prompt: user,
        options: {
          model: "sonnet", // the bot's own small tasks; owner: no Haiku
          systemPrompt: system,
          settingSources: [],
          allowedTools: [],
          maxTurns: 4,
          outputFormat: { type: "json_schema", schema },
          // a service call, not a conversation: saved, it showed up in /resume once per Telegram message
          persistSession: false,
          abortController,
        },
      });
      for await (const m of it as AsyncIterable<any>) {
        if (m.type !== "result") continue;
        if (m.subtype !== "success") throw new Error(`llm result: ${m.subtype}`);
        return m.structured_output;
      }
      throw new Error("llm: no result");
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => { abortController.abort(); rej(new Error("llm timeout")); }, timeoutMs);
    });
    try {
      return await Promise.race([run, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export type Intent = {
  intent: "new" | "open" | "status" | "sessions" | "stop" | "interrupt" | "stopall" | "message" | "unknown";
  session?: string;
  cwd?: string;
  text?: string;
  /** sessions: how many to show, if the owner said so */
  limit?: number;
  /** open/message: a number from the last list the bot showed («вторую», «открой 3») */
  pick?: number;
};

const INTENTS: Intent["intent"][] = ["new", "open", "status", "sessions", "stop", "interrupt", "stopall", "message", "unknown"];

const INTENT_SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: INTENTS },
    session: { type: "string" },
    cwd: { type: "string" },
    text: { type: "string" },
    limit: { type: "integer" },
    pick: { type: "integer" },
  },
  required: ["intent"],
  additionalProperties: false,
};

const INTENT_SYSTEM = `Ты разбираешь сообщение владельца Telegram-бота, который управляет сессиями Claude Code.
Верни JSON по схеме. intent:
- new: запустить новую сессию (cwd — папка, если названа; session — имя, если названо; text — задача). Сюда же — новый проект: «хочу сделать проект …, создай папку E:\\имя» / «начни проект в C:\\проект»: cwd — эта папка (её может ещё не быть), text — вся идея и задача владельца целиком, своими словами не сокращай
- open: открыть/продолжить существующую сессию по имени (session — имя как сказано; text — задача, если есть)
- status: что сейчас делает бот (какие сессии работают/ждут)
- sessions: показать список сессий Claude Code («покажи сессии», «последние три сессии», «сессии в C:\\Users\\X»): cwd — папка, если названа; limit — сколько, если названо число
- stop: закрыть сессию (session); interrupt: прервать текущий шаг («стоп», «остановись») (session, если названа)
- stopall: прервать все работающие сессии («останови все», «стоп всё»)
- open с папкой, но без имени («открой сессию по пути E:\\x») — cwd = папка, session не заполняй
- message: указание/ответ для сессии (session, если названа; text — само указание)
- unknown: непонятно
pick — номер, если владелец ссылается на пункт последнего показанного ему списка («вторую», «открой 3», «в первой»); тогда session не заполняй.
Ничего не выдумывай: если имя сессии не названо — не заполняй session.`;

export async function parseIntent(llm: LlmCall, text: string, knownSessions: string[]): Promise<Intent> {
  try {
    const user = `Известные сессии: ${knownSessions.length ? knownSessions.join(", ") : "нет"}\nСообщение: ${text}`;
    const r = (await llm(INTENT_SYSTEM, user, INTENT_SCHEMA)) as Record<string, unknown> | null;
    if (!r || typeof r !== "object" || !INTENTS.includes(r.intent as Intent["intent"])) return { intent: "unknown" };
    const out: Intent = { intent: r.intent as Intent["intent"] };
    for (const k of ["session", "cwd", "text"] as const) if (typeof r[k] === "string" && r[k]) out[k] = r[k] as string;
    if (Number.isInteger(r.limit) && (r.limit as number) >= 1) out.limit = Math.min(r.limit as number, 30);
    if (Number.isInteger(r.pick) && (r.pick as number) >= 1) out.pick = r.pick as number;
    return out;
  } catch {
    return { intent: "unknown" };
  }
}
