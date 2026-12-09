#!/usr/bin/env node
// Claude Code PermissionRequest hook → claudegram bridge (localhost).
// Any problem (bot not running, no secret, bad response) → exit 0 with NO output,
// so the CLI shows its normal permission dialog. Never decides on its own.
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

// The bot's own SDK sessions answer permissions through canUseTool — stay out.
if (process.env.TG_BOT_SESSION === "1") quietExit();

let secret;
try {
  secret = readFileSync(process.env.TG_BRIDGE_SECRET_FILE || join(homedir(), ".claude", "tg-bridge.secret"), "utf8").trim();
} catch {
  quietExit();
}
if (!secret) quietExit();

let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (body += c));
process.stdin.on("end", () => {
  const port = Number(process.env.TG_BRIDGE_PORT) || 47821;
  const req = request(
    { host: "127.0.0.1", port, path: "/permission", method: "POST", headers: { "content-type": "application/json", "x-bridge-secret": secret } },
    (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (out += c));
      res.on("end", () => {
        if (res.statusCode !== 200) return quietExit();
        try {
          JSON.parse(out);
        } catch {
          return quietExit();
        }
        process.stdout.write(out);
        process.exit(0);
      });
    },
  );
  // Only the CONNECT is time-limited; the answer itself may take hours (CLI hook timeout governs that).
  const connectTimer = setTimeout(() => { req.destroy(); quietExit(); }, 2000);
  req.on("socket", (s) => s.on("connect", () => clearTimeout(connectTimer)));
  req.on("error", quietExit);
  req.end(withPid(body));
});
