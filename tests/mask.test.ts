import { describe, expect, it } from "vitest";
import { maskSecrets } from "../src/mask.js";

describe("maskSecrets", () => {
  it("masks the value of an export with a secret-looking name", () => {
    const out = maskSecrets("export API_TOKEN=sk-abc123def456");
    expect(out).not.toContain("sk-abc123def456");
    expect(out).toContain("API_TOKEN=");
  });

  it("masks a Telegram bot token anywhere in text", () => {
    const tok = "123456789:" + "A".repeat(35);
    expect(maskSecrets(`curl https://api.telegram.org/bot${tok}/getMe`)).not.toContain(tok);
  });

  it("masks .env-style lines by name, case-insensitive", () => {
    const out = maskSecrets("DB_PASSWORD=hunter2\nclient_secret=xyz789\nPORT=8080\nmy_key=k1k2k3");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("xyz789");
    expect(out).not.toContain("k1k2k3");
    expect(out).toContain("PORT=8080");
  });

  it("masks Anthropic-style keys standing alone", () => {
    expect(maskSecrets("key is sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZ ok")).not.toContain("ZZZZZZZZZZZZZZZZZZZZ");
  });

  it.each([
    ["PASSWORD=hunter2", "hunter2"],
    ["export SECRET=abc123xyz", "abc123xyz"],
    ["TOKEN=abcdef", "abcdef"],
    ["DB_PASS=qwerty1", "qwerty1"],
    ['{"api_key":"k-777-zzz"}', "k-777-zzz"],
    ["password: s3cr3tpw", "s3cr3tpw"],
    ["Authorization: Bearer eyJhbGciOi.abc.def", "eyJhbGciOi.abc.def"],
    ["postgres://admin:S3cretPw@db:5432/x", "S3cretPw"],
    ["git clone https://user:ghtok123@github.com/x", "ghtok123"],
    ["mysql -u root -pS3cretMy db", "S3cretMy"],
    ["aws configure set aws_secret_access_key wJalrXUtnFEMI", "wJalrXUtnFEMI"],
    ["key AKIAIOSFODNN7EXAMPLE here", "AKIAIOSFODNN7EXAMPLE"],
  ])("masks %s", (input, secret) => {
    expect(maskSecrets(input)).not.toContain(secret);
  });

  it.each(["keyboard shortcuts work", "the key point is tests", "npm run build && npm test", "monkey business 123456"])("does not mask ordinary text: %s", (s) => {
    expect(maskSecrets(s)).toBe(s);
  });

  it("leaves ordinary commands untouched", () => {
    expect(maskSecrets("npm test")).toBe("npm test");
  });
});
