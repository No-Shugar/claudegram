// The panel page. All text is set with textContent: session titles come from transcripts and are never HTML.
import { ageText, buildPayload, decodeSnap, limitRows, whenText } from "./core.js";

const tg = window.Telegram && window.Telegram.WebApp;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// Telegram's theme → CSS variables (CSSOM is allowed by the page's CSP; inline styles in markup are not).
function applyTheme() {
  const p = (tg && tg.themeParams) || {};
  const set = (v, c) => c && document.documentElement.style.setProperty(v, c);
  set("--bg", p.bg_color);
  set("--text", p.text_color);
  set("--hint", p.hint_color);
  set("--card", p.secondary_bg_color);
  set("--accent", p.button_color);
  set("--accent-text", p.button_text_color);
  set("--warn", p.destructive_text_color);
}

const STATUS = { working: "работает", waiting: "ждёт ответа", idle: "свободна", error: "ошибка", stopped: "остановлена", limit: "лимит", interrupted: "прервана" };

function render(snap) {
  const now = Date.now();
  const rows = limitRows(snap.l, now);
  const box = $("limit-rows");
  if (!rows.length) box.append(el("p", "muted", "нет данных (они появляются, пока на ПК открыт терминал с Claude)"));
  for (const r of rows) {
    const row = el("div", "row");
    const head = el("div", "row-head");
    head.append(el("span", "", `${r.label}: ${r.pct}%`), el("span", "muted", r.reset));
    const bar = el("div", "bar");
    const fill = el("div", r.pct >= 90 ? "fill high" : "fill");
    fill.style.width = `${r.pct}%`;
    bar.append(fill);
    row.append(head, bar);
    box.append(row);
  }
  const age = ageText(snap.t, now);
  $("age").textContent = age.text;
  $("stale").hidden = !age.stale;

  let chosen = null;
  const list = $("sessions");
  if (!snap.s.length) list.append(el("p", "muted", "Сессий не нашёл."));
  for (const s of snap.s) {
    const b = el("button", "session");
    b.append(el("div", "title", `${s.n}. ${s.title}`));
    const meta = el("div", "meta", `${s.dir ? s.dir + " · " : ""}${whenText(s.at, now)}${s.st ? " · " + (STATUS[s.st] || s.st) : ""}`);
    if (s.cur) meta.append(el("span", "cur", " · ты здесь"));
    b.append(meta);
    b.addEventListener("click", () => {
      for (const x of list.children) x.classList.remove("selected");
      b.classList.add("selected");
      chosen = s;
      $("chosen").textContent = `${s.n}. ${s.title}`;
      // the task box goes right under the chosen card and scrolls with the list
      b.after($("compose"));
      $("compose").hidden = false;
      $("error").hidden = true;
      $("task").focus();
      b.scrollIntoView({ block: "start", behavior: "smooth" });
    });
    list.append(b);
  }

  const go = (a) => {
    if (!chosen) return;
    const p = buildPayload(a, chosen.n, $("task").value, snap.t);
    if (p.error) {
      $("error").textContent = p.error;
      $("error").hidden = false;
      return;
    }
    if (tg && typeof tg.sendData === "function") tg.sendData(p.data); // closes the panel
  };
  $("send").addEventListener("click", () => go("send"));
  $("later").addEventListener("click", () => go("later"));
  $("use").addEventListener("click", () => go("use"));
}

applyTheme();
const snap = decodeSnap(location.hash);
if (snap) render(snap);
else {
  $("limit").hidden = true;
  $("empty").hidden = false;
}
if (tg) {
  tg.ready();
  tg.expand();
}
