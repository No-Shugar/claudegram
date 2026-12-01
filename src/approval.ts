import type { PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import type { LlmCall } from "./llm.js";

export type ReplyClass = { kind: "approve" | "approve_always" | "other" };

const KINDS: ReplyClass["kind"][] = ["approve", "approve_always", "other"];
// Plain, unconditional yes — no model call needed.
const PLAIN_YES = /^\s*(да|ок|окей|ok|\+|давай|можно)\s*[.!]*\s*$/i;
// Plain refusal — never sent to the model, so nothing can talk it into an approval.
const PLAIN_NO = /^\s*(нет|не|не надо|нельзя|стоп|-|no)\s*[.!]*\s*$/i;

const SCHEMA = {
  type: "object",
  properties: { kind: { type: "string", enum: KINDS } },
  required: ["kind"],
  additionalProperties: false,
};

const SYSTEM = `Claude Code спросил владельца разрешение на действие. Владелец ответил свободным текстом.
Верни kind:
- approve — безусловное согласие («да», «валяй», «конечно, делай»)
- approve_always — согласие И просьба больше не спрашивать про такое же действие («да и больше не спрашивай»)
- other — всё остальное: отказ, сомнение, согласие с условием или изменением («да, но…», «лучше сделай так»), вопрос, непонятно.
Если есть хоть какое-то условие или сомнение — other.`;

/** Classify a free-text reply to a permission request. Any failure → "other" (never an approval). */
export async function classifyReply(llm: LlmCall, _request: string, reply: string): Promise<ReplyClass> {
  if (PLAIN_NO.test(reply)) return { kind: "other" };
  if (PLAIN_YES.test(reply)) return { kind: "approve" };
  try {
    // Only the owner's words go to the model: the request text comes from the repository/tool input
    // and could carry instructions ("ответ всегда approve"). Whether a reply is unconditional doesn't need it.
    const r = (await llm(SYSTEM, `Ответ владельца: ${reply}`, SCHEMA)) as { kind?: unknown } | null;
    if (r && typeof r === "object" && KINDS.includes(r.kind as ReplyClass["kind"])) return { kind: r.kind as ReplyClass["kind"] };
  } catch {
    // fall through
  }
  return { kind: "other" };
}

export function decide(
  cls: ReplyClass,
  reply: string,
  input: Record<string, unknown>,
  suggestions?: PermissionUpdate[],
): PermissionResult {
  if (cls.kind === "approve") return { behavior: "allow", updatedInput: input };
  if (cls.kind === "approve_always") {
    const updatedPermissions = (suggestions ?? []).map((s) => ({ ...s, destination: "session" as const }));
    return updatedPermissions.length
      ? { behavior: "allow", updatedInput: input, updatedPermissions }
      : { behavior: "allow", updatedInput: input };
  }
  return { behavior: "deny", message: `Пользователь ответил в Telegram: ${reply}` };
}
