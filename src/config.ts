import { randomBytes } from "node:crypto";

export class ConfigError extends Error {}

export type Config = {
  botToken: string;
  ownerId: number;
  dataDir: string;
  bridgePort: number;
  bridgeSecret: string;
  voiceUrl: string;
  maxSessions: 3;
  /** How bot sessions treat file edits: "default" asks (in Telegram), "acceptEdits" lets them through. */
  permissionMode: "default" | "acceptEdits";
  /** The panel page (Mini App); https only — the page sends commands to the bot. */
  panelUrl?: string;
};

export function loadConfig(env: Record<string, string | undefined>): Config {
  if (env.ANTHROPIC_API_KEY) {
    throw new ConfigError(
      "Задан ANTHROPIC_API_KEY: SDK стал бы списывать деньги по API-ключу вместо подписки Pro. Уберите переменную и перезапустите бота.",
    );
  }
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!botToken) throw new ConfigError("Не задан TELEGRAM_BOT_TOKEN в .env");
  const rawOwner = env.ALLOWED_USER_ID?.trim() ?? "";
  if (!/^\d+$/.test(rawOwner)) throw new ConfigError("ALLOWED_USER_ID должен быть числом — ваш Telegram ID (@userinfobot)");
  if (rawOwner === botToken.split(":")[0]) {
    throw new ConfigError("ALLOWED_USER_ID совпадает с ID самого бота — нужен ваш личный Telegram ID (@userinfobot)");
  }
  const mode = env.PERMISSION_MODE?.trim() || "default";
  if (mode !== "default" && mode !== "acceptEdits") {
    throw new ConfigError("PERMISSION_MODE: только default (спрашивать) или acceptEdits (правки без вопросов)");
  }
  const panelUrl = env.PANEL_URL?.trim() || undefined;
  if (panelUrl && !/^https:\/\/[^\s#]+$/.test(panelUrl)) {
    throw new ConfigError("PANEL_URL должен начинаться с https:// (страница панели отправляет команды боту)");
  }
  return {
    botToken,
    permissionMode: mode,
    panelUrl,
    ownerId: Number(rawOwner),
    dataDir: env.DATA_DIR?.trim() || "data",
    bridgePort: Number(env.BRIDGE_PORT) || 47821,
    bridgeSecret: env.BRIDGE_SECRET?.trim() || randomBytes(24).toString("hex"),
    voiceUrl: env.VOICE_URL?.trim() || "http://127.0.0.1:47822",
    maxSessions: 3,
  };
}
