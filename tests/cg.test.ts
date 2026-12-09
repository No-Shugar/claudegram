import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// a stand-in for claude: prints the arguments it got, exits with 3
const fakeClaude = () => {
  const dir = mkdtempSync(join(tmpdir(), "cg-"));
  const f = join(dir, "fake-claude.mjs");
  writeFileSync(f, "console.log(JSON.stringify(process.argv.slice(2))); process.exit(3);");
  return f;
};

describe("cg launcher", () => {
  it("starts claude with claudegram's channel and passes the owner's own arguments through", () => {
    const fake = fakeClaude();
    const r = spawnSync(process.execPath, [resolve("scripts/cg.mjs"), "--resume", "abc"], {
      env: { ...process.env, CLAUDEGRAM_CLAUDE_BIN: process.execPath, CLAUDEGRAM_CLAUDE_ARGS: fake },
      encoding: "utf8",
    });
    expect(r.status).toBe(3); // claude's exit code comes back
    const args: string[] = JSON.parse(r.stdout.trim());
    const at = args.indexOf("--mcp-config");
    expect(at).toBeGreaterThanOrEqual(0);
    const cfg = JSON.parse(readFileSync(args[at + 1], "utf8"));
    expect(cfg.mcpServers.claudegram.command).toBe(process.execPath);
    expect(cfg.mcpServers.claudegram.args).toEqual([resolve("dist/channel.js")]);
    expect(args.slice(args.indexOf("--dangerously-load-development-channels"), args.indexOf("--dangerously-load-development-channels") + 2)).toEqual(["--dangerously-load-development-channels", "server:claudegram"]);
    expect(args.slice(-2)).toEqual(["--resume", "abc"]);
  });

  it("cg with no arguments shows the session list; the number typed opens that session in its folder", () => {
    const fake = fakeClaude();
    const folder = mkdtempSync(join(tmpdir(), "sess-"));
    const sessions = [
      { sessionId: "a1", customTitle: "Первая", lastModified: 1, cwd: folder },
      { sessionId: "b2", customTitle: "Вторая", lastModified: 2 },
    ];
    const r = spawnSync(process.execPath, [resolve("scripts/cg.mjs")], {
      env: { ...process.env, CLAUDEGRAM_CLAUDE_BIN: process.execPath, CLAUDEGRAM_CLAUDE_ARGS: fake, CLAUDEGRAM_SESSIONS_JSON: JSON.stringify(sessions) },
      input: "1\n",
      encoding: "utf8",
    });
    expect(r.stdout).toContain(" 1. Первая");
    expect(r.stdout).toContain(" 2. Вторая");
    // the question has no line break after it (stdin is piped): claude's argument list follows it on the same line
    const args: string[] = JSON.parse(r.stdout.slice(r.stdout.lastIndexOf('["')));
    expect(args.slice(-2)).toEqual(["--resume", "a1"]);
    expect(args).toContain("server:claudegram");
  });

  it("cg new starts a fresh session here without asking", () => {
    const fake = fakeClaude();
    const r = spawnSync(process.execPath, [resolve("scripts/cg.mjs"), "new"], {
      env: { ...process.env, CLAUDEGRAM_CLAUDE_BIN: process.execPath, CLAUDEGRAM_CLAUDE_ARGS: fake, CLAUDEGRAM_SESSIONS_JSON: "[]" },
      encoding: "utf8",
    });
    const args: string[] = JSON.parse(r.stdout.trim());
    expect(args.at(-1)).toBe("server:claudegram");
    expect(args).not.toContain("new");
  });

  it("install-cg shows first, writes cg.cmd only with --yes, never overwrites a foreign cg.cmd, removes its own", () => {
    const dir = mkdtempSync(join(tmpdir(), "cgbin-"));
    const run = (...a: string[]) => spawnSync(process.execPath, [resolve("scripts/install-cg.mjs"), ...a], { env: { ...process.env, CG_BIN_DIR: dir }, encoding: "utf8" });
    expect(run().status).toBe(0);
    expect(existsSync(join(dir, "cg.cmd"))).toBe(false);
    expect(run("--yes").status).toBe(0);
    expect(readFileSync(join(dir, "cg.cmd"), "utf8")).toContain(resolve("scripts/cg.mjs"));
    expect(run("--remove", "--yes").status).toBe(0);
    expect(existsSync(join(dir, "cg.cmd"))).toBe(false);
    writeFileSync(join(dir, "cg.cmd"), "@echo someone else's cg");
    expect(run("--yes").status).toBe(1);
    expect(readFileSync(join(dir, "cg.cmd"), "utf8")).toBe("@echo someone else's cg");
  });
});
