#!/usr/bin/env node
// Claude Code UserPromptSubmit hook → claudegram bridge: if the bot continued this session from Telegram
// after this terminal window loaded it, block the prompt with a "/resume" hint (the window shows stale history).
// Any problem → exit 0 with no output (the prompt goes through). Bounded to 3 s: it holds the prompt.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const quietExit = () => process.exit(0);
// the window's Claude pid: lets a `cg` window's channel follow this window to its new session (/clear, /resume)
const withPid = (b) => {
  try {
    return JSON.stringify({ ...JSON.parse(b), claude_pid: process.env.CLAUDE_PID || process.ppid });
  } catch {
    return b;
  }
};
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
  const req = request({ host: "127.0.0.1", port, path: "/prompt-check", method: "POST", headers: { "content-type": "application/json", "x-bridge-secret": secret } }, (res) => {
    let out = "";
    res.setEncoding("utf8");
    res.on("data", (c) => (out += c));
    res.on("end", () => {
      try {
        const j = JSON.parse(out);
        if (res.statusCode === 200 && j.block === true && typeof j.reason === "string") process.stdout.write(JSON.stringify({ decision: "block", reason: j.reason }));
      } catch {
        // ignore — let the prompt through
      }
      process.exit(0);
    });
  });
  req.on("error", quietExit);
  req.end(withPid(body));
});
