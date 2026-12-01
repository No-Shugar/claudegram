// Planned restart (after an update): stops the daemon and marks it as planned; scripts/start.ps1 starts it again.
// The daemon's lock port answers "claudegram <pid>", so the right process is found without guessing.
import { rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// paths from the project folder, not from wherever this is run
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.loadEnvFile(join(root, ".env"));
const dir = process.env.DATA_DIR?.trim() || "data";
const dataDir = isAbsolute(dir) ? dir : join(root, dir);
const port = Number(process.env.LOCK_PORT) || 47823;

const hello = await new Promise((ok) => {
  const s = connect({ port, host: "127.0.0.1" });
  let buf = "";
  s.on("data", (c) => (buf += c));
  s.on("end", () => ok(buf));
  s.on("error", () => ok(""));
  s.setTimeout(2000, () => (s.destroy(), ok("")));
});
const m = /^claudegram (\d+)/.exec(String(hello));
if (!m) {
  console.log("bot is not running");
  process.exit(1);
}
// the marker goes first: the supervisor checks it the moment the daemon exits.
// If the kill fails, it is removed, so a later real crash is not taken for a planned restart.
const marker = join(dataDir, "daemon.restart");
writeFileSync(marker, "");
try {
  process.kill(Number(m[1]));
} catch (e) {
  rmSync(marker, { force: true });
  console.log(`could not stop ${m[1]}: ${e.message}`);
  process.exit(1);
}
console.log(`stopped ${m[1]}; the supervisor starts it again in ~2 s`);
