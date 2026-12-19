#!/usr/bin/env node
/**
 * Записанные реплики вопросов (план P0-08).
 *
 *   node scripts/prompt-audio.mjs keys lines.json
 *       lines.json: [{"language": "ru", "text": "..."}, ...] — утверждённые реплики.
 *       Печатает для каждой имя файла записи: <language>/<key>.
 *   node scripts/prompt-audio.mjs manifest [public/audio/prompts]
 *       Собирает manifest.json из файлов <language>/<key>.(ogg|mp3|wav|m4a).
 *
 * Ключ — SHA-256 от языка и нормализованного текста; он должен совпадать с `promptKey` в
 * `src/speech/questionVoice.ts` (сверяется тестом). Скрипт ничего не отправляет в сеть.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LANGUAGES = ["ru", "kk"];
const FILE = /^([0-9a-f]{64})\.(ogg|mp3|wav|m4a)$/;

export function promptText(text) {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

export function promptKey(language, text) {
  return createHash("sha256").update(language + "\n" + promptText(text), "utf8").digest("hex");
}

export function buildManifest(directory) {
  const lines = {};
  for (const language of LANGUAGES) {
    const folder = join(directory, language);
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder).sort()) {
      const match = FILE.exec(name);
      if (!match) throw new Error(`Unexpected file: ${language}/${name}`);
      if (lines[match[1]]) throw new Error(`Two recordings for one line: ${match[1]}`);
      lines[match[1]] = {
        file: `${language}/${name}`,
        sha256: createHash("sha256").update(readFileSync(join(folder, name))).digest("hex"),
      };
    }
  }
  return { version: 1, lines };
}

function main([command, argument]) {
  if (command === "keys" && argument) {
    for (const line of JSON.parse(readFileSync(argument, "utf8"))) {
      if (!LANGUAGES.includes(line.language) || typeof line.text !== "string" || !promptText(line.text)) {
        throw new Error("Each line needs a language (ru|kk) and a text");
      }
      console.log(`${line.language}/${promptKey(line.language, line.text)}\t${promptText(line.text)}`);
    }
    return;
  }
  if (command === "manifest") {
    const directory = argument ?? join(dirname(fileURLToPath(import.meta.url)), "..", "public", "audio", "prompts");
    const manifest = buildManifest(directory);
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    console.log(`${Object.keys(manifest.lines).length} recorded lines`);
    return;
  }
  console.error("Usage: prompt-audio.mjs keys <lines.json> | manifest [directory]");
  process.exitCode = 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
