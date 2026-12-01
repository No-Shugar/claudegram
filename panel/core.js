// Pure helpers of the panel page (no DOM): tested in tests/panel-page.test.ts.

const MAX_SEND_BYTES = 4096; // Telegram's limit for WebApp.sendData
const MAX_TASK = 3000; // the bot refuses longer (src/panel.ts MAX_TASK)

function fromBase64Url(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** The bot's snapshot from "#d=…" (Telegram appends its own "&tgWebApp…" parameters), or null. */
export function decodeSnap(hash) {
  const m = /(?:^#|&)d=([A-Za-z0-9_-]+)/.exec(hash || "");
  if (!m) return null;
  try {
    const o = JSON.parse(fromBase64Url(m[1]));
    return o && o.v === 1 && Array.isArray(o.s) ? o : null;
  } catch {
    return null;
  }
}

const two = (n) => String(n).padStart(2, "0");
const hm = (d) => `${two(d.getHours())}:${two(d.getMinutes())}`;
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "сегодня 09:05" or "30.11 19:51". */
export function whenText(ms, now) {
  const d = new Date(ms);
  return sameDay(d, new Date(now)) ? `сегодня ${hm(d)}` : `${two(d.getDate())}.${two(d.getMonth() + 1)} ${hm(d)}`;
}

/** How old the snapshot is; stale after 30 minutes. */
export function ageText(t, now) {
  const min = Math.floor((now - t) / 60_000);
  return { text: min < 1 ? "данные только что" : `данные ${min} мин назад`, stale: min > 30 };
}

/** Rows for the limit bars; [] when there is no limit data. */
export function limitRows(l, now) {
  if (!l) return [];
  const rows = [];
  const row = (label, w) => w && rows.push({ label, pct: Math.max(0, Math.min(100, Math.round(w[0]))), reset: `сброс ${whenText(w[1], now)}` });
  row("5 часов", l.h5);
  row("Неделя", l.wk);
  return rows;
}

/** The data sent back to the bot, or an error to show (nothing is sent then). */
export function buildPayload(a, n, text, p) {
  const t = String(text || "").trim();
  if ((a === "send" || a === "later") && !t) return { error: "Напиши текст задачи" };
  if (t.length > MAX_TASK) return { error: "Слишком длинная задача — сократи" };
  const data = JSON.stringify({ v: 1, p, a, n, t }); // p: this panel's stamp (snapshot time)
  if (new TextEncoder().encode(data).length > MAX_SEND_BYTES) return { error: "Слишком длинная задача — сократи" };
  return { data };
}
