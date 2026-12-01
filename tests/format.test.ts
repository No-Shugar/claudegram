import { describe, expect, it } from "vitest";
import { formatOutgoing } from "../src/format.js";

describe("formatOutgoing", () => {
  it("starts a permission with project · part and puts detail in <code>", () => {
    const [first] = formatOutgoing({ kind: "permission", project: "atlas", part: "rate-limiter", origin: "bot", body: "хочу запустить тесты. Можно?", detail: "npm test" });
    expect(first.startsWith("🔐 atlas · rate-limiter:")).toBe(true);
    expect(first).toContain("<code>npm test</code>");
  });

  it("marks terminal sessions", () => {
    const [first] = formatOutgoing({ kind: "question", project: "atlas", part: "api", origin: "terminal", body: "какой порт?" });
    expect(first.startsWith("❓ atlas (терминал) · api:")).toBe(true);
  });

  it("omits the part separator when there is no part", () => {
    const [first] = formatOutgoing({ kind: "done", project: "atlas", origin: "bot", body: "готово" });
    expect(first.startsWith("💬 atlas:")).toBe(true); // a session's answer: always 💬 name:
  });

  it("escapes HTML in the body", () => {
    const [first] = formatOutgoing({ kind: "info", project: "p", origin: "bot", body: "<script>alert(1)</script> & co" });
    expect(first).not.toContain("<script>");
    expect(first).toContain("&lt;script&gt;");
    expect(first).toContain("&amp; co");
  });

  it("splits long bodies into chunks of at most 4096 chars, header on the first", () => {
    const chunks = formatOutgoing({ kind: "done", project: "p", origin: "bot", body: "слово ".repeat(1700) });
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4096);
    expect(chunks[0].startsWith("💬 p:")).toBe(true);
  });

  it("masks secrets in detail", () => {
    const [first] = formatOutgoing({ kind: "permission", project: "p", origin: "bot", body: "можно?", detail: "export API_TOKEN=sk-abc123def456ghi" });
    expect(first).not.toContain("sk-abc123def456ghi");
  });
});
