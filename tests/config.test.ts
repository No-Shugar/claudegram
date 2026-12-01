import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const base = { TELEGRAM_BOT_TOKEN: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", ALLOWED_USER_ID: "555000111" };

describe("loadConfig", () => {
  it("refuses to start when ANTHROPIC_API_KEY is set (would bill API instead of Pro)", () => {
    expect(() => loadConfig({ ...base, ANTHROPIC_API_KEY: "sk-ant-x" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, ANTHROPIC_API_KEY: "sk-ant-x" })).toThrow(/ANTHROPIC_API_KEY/);
  });

  it("treats an empty ANTHROPIC_API_KEY as unset", () => {
    expect(loadConfig({ ...base, ANTHROPIC_API_KEY: "" }).ownerId).toBe(555000111);
  });

  it("requires TELEGRAM_BOT_TOKEN", () => {
    expect(() => loadConfig({ ALLOWED_USER_ID: "1" })).toThrow(/TELEGRAM_BOT_TOKEN/);
  });

  it("requires a numeric ALLOWED_USER_ID", () => {
    expect(() => loadConfig({ ...base, ALLOWED_USER_ID: "abc" })).toThrow(/ALLOWED_USER_ID/);
  });

  it("refuses ALLOWED_USER_ID equal to the bot's own id", () => {
    expect(() => loadConfig({ ...base, ALLOWED_USER_ID: "123456789" })).toThrow(/ALLOWED_USER_ID/);
  });

  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.bridgePort).toBe(47821);
    expect(c.maxSessions).toBe(3);
    expect(c.voiceUrl).toBe("http://127.0.0.1:47822");
  });

  it("permission mode: «default» (ask) unless the owner opts in to acceptEdits", () => {
    expect(loadConfig(base).permissionMode).toBe("default");
    expect(loadConfig({ ...base, PERMISSION_MODE: "acceptEdits" }).permissionMode).toBe("acceptEdits");
    expect(() => loadConfig({ ...base, PERMISSION_MODE: "bypassPermissions" })).toThrow(/PERMISSION_MODE/);
  });

  it("PANEL_URL must be https (the page controls the bot), or unset", () => {
    expect(loadConfig(base).panelUrl).toBeUndefined();
    expect(loadConfig({ ...base, PANEL_URL: "https://me.github.io/panel/" }).panelUrl).toBe("https://me.github.io/panel/");
    expect(() => loadConfig({ ...base, PANEL_URL: "http://me.github.io/panel/" })).toThrow(/PANEL_URL/);
  });
});
