#!/usr/bin/env node
// Adds (or with --remove, removes) the claudegram terminal hooks in ~/.claude/settings.json.
//   node scripts/install-hook.mjs            → show what would change, write nothing
//   node scripts/install-hook.mjs --yes      → back up settings.json, then write
//   node scripts/install-hook.mjs --remove --yes
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const file = join(homedir(), ".claude", "settings.json");
const yes = process.argv.includes("--yes");
const remove = process.argv.includes("--remove");

const entries = {
  PermissionRequest: { hooks: [{ type: "command", command: "node", args: [`${root}/hooks/permission-request.mjs`], timeout: 86400 }] },
  Stop: { hooks: [{ type: "command", command: "node", args: [`${root}/hooks/stop.mjs`], timeout: 10 }] },
  // stale-window guard: an open terminal window must /resume after the bot continued its session from Telegram
  UserPromptSubmit: { hooks: [{ type: "command", command: "node", args: [`${root}/hooks/prompt-check.mjs`], timeout: 5 }] },
  SessionStart: { hooks: [{ type: "command", command: "node", args: [`${root}/hooks/session-start.mjs`], timeout: 5 }] },
};
// one hook per event, matched by its own file (an event may hold other claudegram hooks in the future)
const ours = (event) => (group) => (group?.hooks ?? []).some((h) => (h.args ?? []).some((a) => String(a) === entries[event].hooks[0].args[0]));

const settings = JSON.parse(readFileSync(file, "utf8"));
settings.hooks ??= {};
const changes = [];
for (const [event, entry] of Object.entries(entries)) {
  const list = (settings.hooks[event] ??= []);
  const has = list.some(ours(event));
  if (remove && has) {
    settings.hooks[event] = list.filter((g) => !ours(event)(g));
    changes.push(`- ${event}: убрать хук claudegram`);
  } else if (!remove && !has) {
    list.push(entry);
    changes.push(`+ ${event}: ${JSON.stringify(entry)}`);
  }
}

if (!changes.length) {
  console.log("Ничего менять не нужно.");
  process.exit(0);
}
console.log(`Файл: ${file}\n${changes.join("\n")}`);
if (!yes) {
  console.log("\nНичего не записано. Чтобы применить: добавь --yes");
  process.exit(0);
}
const backup = `${file}.bak-${Date.now()}`;
copyFileSync(file, backup);
writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
console.log(`\nЗаписано. Резервная копия: ${backup}`);
