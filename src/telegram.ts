import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Bot, type BotConfig, type Context } from "grammy";
import type { Config } from "./config.js";
import { escapeHtml } from "./format.js";
import { maskSecrets } from "./mask.js";
import type { Inbound } from "./route.js";

export type BotHandlers = {
  onInbound(i: Inbound): Promise<void>;
  onVoice(fileId: string, replyToMsgId?: number): Promise<void>;
  /** Data the panel page sent back (web_app_data), from the owner. */
  onPanel?(data: string): Promise<void>;
  /** The owner tapped an inline button (its callback data). */
  onButton?(data: string): Promise<void>;
};

export type Button = { text: string; data: string };

export type TelegramIO = {
  bot: Bot;
  send(chunks: string[], replyTo?: number): Promise<number[]>;
  edit(messageId: number, text: string): Promise<void>;
  downloadFile(fileId: string, dir: string, ext: string): Promise<string>;
  /** A message with the one keyboard button that opens the panel at `url`. */
  sendPanelButton(text: string, url: string): Promise<void>;
  /** Plain text with inline buttons under it (rows of buttons). */
  sendButtons(text: string, rows: Button[][]): Promise<number>;
};

export function createBot(cfg: Config, h: BotHandlers, botConfig?: BotConfig<Context>, opts: { albumWaitMs?: number } = {}): TelegramIO {
  const bot = new Bot(cfg.botToken, botConfig);

  // Owner-only, private chat only. Everything else is dropped silently (no reply, no API call).
  bot.use(async (ctx, next) => {
    if (ctx.from?.id !== cfg.ownerId || ctx.chat?.type !== "private") return;
    // A forwarded message is someone else's words: never run it as the owner's command or answer.
    if (ctx.message?.forward_origin) {
      await bot.api.sendMessage(cfg.ownerId, "↪️ Пересланное сообщение не выполняю — это не твои слова. Напиши задачу сам (можно скопировать текст).");
      return;
    }
    await next();
  });

  const downloadFile = async (fileId: string, dir: string, ext: string): Promise<string> => {
    const f = await bot.api.getFile(fileId);
    if (!f.file_path) throw new Error("Telegram не отдал путь к файлу");
    const res = await fetch(`https://api.telegram.org/file/bot${cfg.botToken}/${f.file_path}`);
    if (!res.ok) throw new Error(`скачивание файла: HTTP ${res.status}`);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${Date.now()}-${fileId.slice(-12).replace(/[^\w-]/g, "")}${ext}`);
    await writeFile(path, Buffer.from(await res.arrayBuffer()));
    return path;
  };

  const inbox = join(cfg.dataDir, "inbox");

  // The panel's choice (sendData). The owner-only middleware above already dropped anyone else's.
  bot.on("message:web_app_data", async (ctx) => {
    await h.onPanel?.(ctx.message.web_app_data.data);
  });

  // A tap on an inline button. The owner-only middleware above already dropped anyone else's.
  bot.on("callback_query:data", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => undefined); // stops the button's spinner
    await h.onButton?.(ctx.callbackQuery.data);
  });

  bot.on("message:text", async (ctx) => {
    await h.onInbound({ text: ctx.message.text, replyToMsgId: ctx.message.reply_to_message?.message_id, images: [], fromVoice: false });
  });

  /** Download every picture of one task, then hand it on — or, if any fails, say so once and send nothing. */
  const deliverPhotos = async (fileIds: string[], caption: string, replyToMsgId?: number): Promise<void> => {
    const images: string[] = [];
    try {
      for (const id of fileIds) images.push(await downloadFile(id, inbox, ".jpg"));
    } catch (e) {
      // Never send the task without the pictures it is about: say so, keep the caption for a resend.
      const what = fileIds.length > 1 ? `Одно из ${fileIds.length} фото не скачалось` : "Фото не скачалось";
      const was = caption ? `\nПодпись была: «${escapeHtml(caption)}»` : "";
      await bot.api.sendMessage(cfg.ownerId, maskSecrets(`⚠️ ${what} (${escapeHtml((e as Error).message)}). Задачу без него не отправляю — пришли ещё раз.${was}`), { parse_mode: "HTML" });
      return;
    }
    await h.onInbound({ text: caption, replyToMsgId, images, fromVoice: false });
  };

  // Telegram sends an album as separate messages sharing media_group_id: collect them into one task.
  const albums = new Map<string, { fileIds: string[]; caption: string; replyTo?: number; timer?: NodeJS.Timeout }>();
  const albumWaitMs = opts.albumWaitMs ?? 1500;

  bot.on("message:photo", async (ctx) => {
    const fileId = ctx.message.photo.at(-1)!.file_id;
    const caption = ctx.message.caption ?? "";
    const replyTo = ctx.message.reply_to_message?.message_id;
    const group = ctx.message.media_group_id;
    if (!group) return deliverPhotos([fileId], caption, replyTo);
    const a = albums.get(group) ?? { fileIds: [], caption: "" };
    a.fileIds.push(fileId);
    if (caption && !a.caption) a.caption = caption;
    a.replyTo ??= replyTo;
    clearTimeout(a.timer);
    a.timer = setTimeout(() => {
      albums.delete(group);
      void deliverPhotos(a.fileIds, a.caption, a.replyTo).catch(() => undefined);
    }, albumWaitMs);
    albums.set(group, a);
  });

  bot.on("message:voice", async (ctx) => {
    await h.onVoice(ctx.message.voice.file_id, ctx.message.reply_to_message?.message_id);
  });

  const send = async (chunks: string[], replyTo?: number): Promise<number[]> => {
    const ids: number[] = [];
    for (const [i, text] of chunks.entries()) {
      const m = await bot.api.sendMessage(cfg.ownerId, maskSecrets(text), {
        parse_mode: "HTML",
        ...(i === 0 && replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      });
      ids.push(m.message_id);
    }
    return ids;
  };

  const edit = async (messageId: number, text: string): Promise<void> => {
    await bot.api.editMessageText(cfg.ownerId, messageId, maskSecrets(text), { parse_mode: "HTML" });
  };

  const sendPanelButton = async (text: string, url: string) => {
    await bot.api.sendMessage(cfg.ownerId, text, {
      reply_markup: { keyboard: [[{ text: "📱 Панель", web_app: { url } }]], resize_keyboard: true, is_persistent: true },
    });
  };

  const sendButtons = async (text: string, rows: Button[][]) => {
    const m = await bot.api.sendMessage(cfg.ownerId, maskSecrets(text), {
      reply_markup: { inline_keyboard: rows.map((r) => r.map((b) => ({ text: maskSecrets(b.text), callback_data: b.data }))) },
    });
    return m.message_id;
  };

  return { bot, send, edit, downloadFile, sendPanelButton, sendButtons };
}
