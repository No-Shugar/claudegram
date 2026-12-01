import type { Registry } from "./registry.js";

/**
 * After a daemon restart no SDK process survives, so anything "in flight" is dead.
 * Mark it interrupted, drop stale pending requests (never approve them), and return
 * one message for the owner — or undefined if nothing was in flight. Nothing resumes by itself.
 */
export async function recoverOnStart(reg: Registry): Promise<string | undefined> {
  const lines: string[] = [];
  for (const r of reg.all()) {
    const inFlight = r.pending || r.status === "working" || r.status === "waiting";
    if (!inFlight) continue;
    if (r.origin === "terminal") {
      // the terminal's own CLI owns that session; the bridge will re-register it if it asks again
      await reg.update(r.name, (x) => ({ ...x, pending: undefined, status: "idle" }));
      continue;
    }
    lines.push(r.pending ? `${r.name} (ждал разрешения на ${r.pending.summary})` : `${r.name} (работал)`);
    await reg.update(r.name, (x) => ({ ...x, pending: undefined, status: "interrupted" }));
  }
  if (!lines.length) return undefined;
  return `⚠️ Бот перезапущен. Прерваны: ${lines.join(", ")}. Продолжить? Напиши «продолжи ${lines[0].split(" (")[0]}».`;
}
