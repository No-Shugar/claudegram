const MASK = "•••";

// Secret-looking NAME followed by =, :, or JSON ":" and a value. The keyword may be the whole name.
const NAME = String.raw`[A-Za-z0-9_\-]*(?:token|secret|pass(?:word|wd)?|pwd|key|auth|credential|cookie|session)[A-Za-z0-9_\-]*`;
const NAMED = new RegExp(String.raw`(["']?)(${NAME})\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}&]+)`, "gi");
// Telegram bot token: <digits>:<url-safe chars>. No leading \b: in API URLs it follows "bot".
const TG_TOKEN = /(?<!\d)\d{6,}:[A-Za-z0-9_-]{30,}/g;
// Anthropic/OpenAI style keys, GitHub tokens, AWS access key ids, Slack tokens.
const KEYS = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g;
// Authorization: Bearer/Basic <token>
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/g;
// Credentials in URLs: scheme://user:password@host
const URL_CREDS = /(\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)[^@\s]+@/gi;
// mysql/mysqldump -p<password> (no space)
const MYSQL_P = /(\bmysql\w*\b[^\n]*?\s-p)(\S+)/g;
// "<name containing secret/key/password> <value>" as positional args, e.g. aws configure set aws_secret_access_key X
// Only snake_case names (aws_secret_access_key) — plain words like "keyboard" must not trigger.
const POS_NAME = String.raw`[A-Za-z0-9]*_[A-Za-z0-9_]*(?:token|secret|password|passwd|key)[A-Za-z0-9_]*`;
const POSITIONAL = new RegExp(String.raw`(\b${POS_NAME}\s+)([^\s-][^\s]{5,})`, "gi");

export function maskSecrets(text: string): string {
  return text
    .replace(TG_TOKEN, MASK)
    .replace(KEYS, MASK)
    .replace(BEARER, (_m, kind: string) => `${kind} ${MASK}`)
    .replace(URL_CREDS, (_m, pre: string) => `${pre}${MASK}@`)
    .replace(MYSQL_P, (_m, pre: string) => `${pre}${MASK}`)
    .replace(NAMED, (_m, q: string, name: string, sep: string) => `${q}${name}${q}${sep}${q ? `"${MASK}"` : MASK}`)
    .replace(POSITIONAL, (_m, pre: string) => `${pre}${MASK}`);
}
