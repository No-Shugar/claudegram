#!/usr/bin/env node
// Claude Code SessionStart hook → claudegram bridge: this terminal window has (re)loaded the session
// (startup / resume), so it now shows everything the bot wrote. Never prints anything; any problem → exit 0.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const quietExit = () => process.exit(0);
if (process.env.TG_BOT_SESSION === "1") quietExit();
setTimeout(quietExit, 3000).unref();

let secret;
try {
  secret = readFileSync(process.env.TG_BRIDGE_SECRET_FILE || join(homedir(), ".claude", "tg-bridge.secret"), "utf8").trim();
} catch {
  quietExit();
}

let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (body += c));
process.stdin.on("end", () => {
  const port = Number(process.env.TG_BRIDGE_PORT) || 47821;
  const req = request({ host: "127.0.0.1", port, path: "/session-start", method: "POST", headers: { "content-type": "application/json", "x-bridge-secret": secret } }, (res) => {
    res.resume();
    res.on("end", quietExit);
  });
  req.on("error", quietExit);
  req.end(body);
});
