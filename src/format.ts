import { maskSecrets } from "./mask.js";

export type Origin = "bot" | "terminal";

export type Outgoing = {
  kind: "permission" | "question" | "done" | "error" | "info";
  project: string;
  part?: string;
  origin: Origin;
  body: string;
  detail?: string;
};

// done = a session's answer: always "💬 name:" so the owner sees where it came from (chat mode)
const ICON: Record<Outgoing["kind"], string> = { permission: "🔐", question: "❓", done: "💬", error: "⚠️", info: "ℹ️" };
const LIMIT = 4096;
const DETAIL_MAX = 3000;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Split raw text into pieces whose escaped form fits `budget`, preferring whitespace boundaries. */
function splitEscaped(raw: string, budget: number): string[] {
  const out: string[] = [];
  let rest = raw;
  while (rest.length) {
    let end = Math.min(rest.length, budget);
    while (end > 0 && escapeHtml(rest.slice(0, end)).length > budget) end = Math.floor(end * 0.9);
    if (end < rest.length) {
      const ws = rest.lastIndexOf(" ", end - 1);
      const nl = rest.lastIndexOf("\n", end - 1);
      const cut = Math.max(ws, nl);
      if (cut > end / 2) end = cut + 1;
    }
    out.push(escapeHtml(rest.slice(0, end)));
    rest = rest.slice(end);
  }
  return out;
}

/** Telegram HTML text for one outgoing message: masked, escaped, split into ≤4096-char chunks. */
export function formatOutgoing(m: Outgoing): string[] {
  const where = `${m.project}${m.origin === "terminal" ? " (терминал)" : ""}${m.part ? ` · ${m.part}` : ""}`;
  const head = `${ICON[m.kind]} ${escapeHtml(maskSecrets(where))}: `;
  const detailRaw = m.detail ? maskSecrets(m.detail).slice(0, DETAIL_MAX) : "";
  const detail = detailRaw ? `\n<code>${escapeHtml(detailRaw)}</code>` : "";

  const pieces = splitEscaped(maskSecrets(m.body), LIMIT - head.length);
  const chunks = pieces.map((p, i) => (i === 0 ? head + p : p));
  if (chunks.length === 0) chunks.push(head.trimEnd());
  const last = chunks.length - 1;
  if (detail) {
    if (chunks[last].length + detail.length <= LIMIT) chunks[last] += detail;
    else chunks.push(detail.trimStart());
  }
  return chunks;
}
