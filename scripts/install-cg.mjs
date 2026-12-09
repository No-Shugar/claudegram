#!/usr/bin/env node
// Puts a `cg` command (= claude with claudegram's channel) into a folder on your PATH.
//   node scripts/install-cg.mjs            → show what would be written, write nothing
//   node scripts/install-cg.mjs --yes      → write cg.cmd
//   node scripts/install-cg.mjs --remove --yes
// Folder: CG_BIN_DIR, else %USERPROFILE%\.local\bin (where Claude Code's own installer puts claude.exe).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = process.env.CG_BIN_DIR || join(homedir(), ".local", "bin");
const file = join(dir, "cg.cmd");
const yes = process.argv.includes("--yes");
const remove = process.argv.includes("--remove");
const content = `@echo off\r\nrem claudegram: claude with the Telegram channel (installed by scripts/install-cg.mjs)\r\nnode "${join(root, "scripts", "cg.mjs")}" %*\r\n`;

const exists = existsSync(file);
if (exists && !readFileSync(file, "utf8").includes("claudegram")) {
  console.error(`${file} уже есть и он не от claudegram — не трогаю. Укажи другую папку: CG_BIN_DIR=...`);
  process.exit(1);
}
if (remove) {
  if (!exists) console.log("cg не установлен — нечего убирать.");
  else if (!yes) console.log(`Удалю ${file}. Запусти с --yes.`);
  else {
    rmSync(file);
    console.log(`Удалил ${file}.`);
  }
  process.exit(0);
}
const onPath = (process.env.PATH ?? "").split(delimiter).some((p) => p && resolve(p).toLowerCase() === resolve(dir).toLowerCase());
if (!yes) {
  console.log(`Запишу ${file}:\n${content}`);
  if (!onPath) console.log(`⚠️ ${dir} нет в PATH — после установки добавь эту папку в PATH, иначе команда cg не найдётся.`);
  console.log("Запусти с --yes.");
  process.exit(0);
}
mkdirSync(dir, { recursive: true });
writeFileSync(file, content);
console.log(`Готово: ${file}. Открывай окна Claude Code командой cg вместо claude.${onPath ? "" : `\n⚠️ Добавь ${dir} в PATH.`}`);
