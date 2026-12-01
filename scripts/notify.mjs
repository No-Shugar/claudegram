// Sends the owner a plain-text Telegram message. Usage: node scripts/notify.mjs "текст"  (reads .env; prints no secrets)
process.loadEnvFile(".env");
const text = process.argv.slice(2).join(" ").trim();
if (!text) throw new Error("no text");
const res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ chat_id: Number(process.env.ALLOWED_USER_ID), text }),
});
const body = await res.json();
console.log(body.ok ? "sent" : `failed: ${body.description}`);
