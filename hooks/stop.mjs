#!/usr/bin/env node
// Claude Code Stop hook → claudegram bridge: if the owner queued a message in Telegram for
// this terminal session, return {"decision":"block","reason":...} so Claude continues with it.
// Any problem → exit 0 with no output (normal stop). Bounded to 5 s: a Stop hook holds the CLI.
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
setTimeout(quietExit, 5000).unref();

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
  const req = request({ host: "127.0.0.1", port, path: "/stop", method: "POST", headers: { "content-type": "application/json", "x-bridge-secret": secret } }, (res) => {
    let out = "";
    res.setEncoding("utf8");
    res.on("data", (c) => (out += c));
    res.on("end", () => {
      try {
        const j = JSON.parse(out);
        if (res.statusCode === 200 && j.decision === "block" && typeof j.reason === "string") process.stdout.write(JSON.stringify(j));
      } catch {
        // ignore
      }
      process.exit(0);
    });
  });
  req.on("error", quietExit);
  req.end(withPid(body));
});
