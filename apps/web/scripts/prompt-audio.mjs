#!/usr/bin/env node
/**
 * Записанные реплики вопросов (план P0-08).
 *
 *   node scripts/prompt-audio.mjs keys lines.json
 *       lines.json: [{"language": "ru", "text": "..."}, ...] — утверждённые реплики.
 *       Печатает для каждой имя файла записи: <language>/<key>.
 *   node scripts/prompt-audio.mjs manifest [public/audio/prompts]
 *       Собирает manifest.json из файлов <language>/<key>.(ogg|mp3|wav|m4a). Файл, который не
 *       является звуком своего формата, пуст или больше 5 МБ, останавливает сборку.
 *   node scripts/prompt-audio.mjs check lines.json [public/audio/prompts]
 *       Сверяет записи со списком реплик («Скачать список для записи» на экране методики):
 *       чего не хватает, что лишнее, совпадает ли manifest.json с файлами. Код 1 — есть замечания.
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
const MAX_BYTES = 5 * 1024 * 1024;
const SIGNATURES = {
  ogg: (bytes) => bytes.toString("latin1", 0, 4) === "OggS",
  wav: (bytes) => bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE",
  mp3: (bytes) => bytes.toString("latin1", 0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0),
  m4a: (bytes) => bytes.toString("latin1", 4, 8) === "ftyp",
};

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
      const bytes = readFileSync(join(folder, name));
      if (bytes.length > MAX_BYTES || !SIGNATURES[match[2]](bytes)) {
        throw new Error(`Not a usable ${match[2]} recording: ${language}/${name}`);
      }
      lines[match[1]] = {
        file: `${language}/${name}`,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    }
  }
  return { version: 1, lines };
}

function readLines(file) {
  const lines = JSON.parse(readFileSync(file, "utf8"));
  for (const line of lines) {
    if (!LANGUAGES.includes(line.language) || typeof line.text !== "string" || !promptText(line.text)) {
      throw new Error("Each line needs a language (ru|kk) and a text");
    }
  }
  return lines;
}

/** Замечания к записям: пустой список — каждая реплика записана, лишнего нет, манифест свежий. */
export function checkRecordings(lines, directory) {
  const built = buildManifest(directory);
  const file = join(directory, "manifest.json");
  const problems = [];
  const wanted = new Set();
  for (const { item, language, text } of lines) {
    const key = promptKey(language, text);
    wanted.add(key);
    if (!built.lines[key]) problems.push(`no recording: ${item ? item + "." : ""}${language} ${language}/${key}`);
    else if (!built.lines[key].file.startsWith(language + "/")) problems.push(`wrong folder: ${built.lines[key].file}`);
  }
  for (const [key, line] of Object.entries(built.lines)) {
    if (!wanted.has(key)) problems.push(`no such line: ${line.file}`);
  }
  if (!existsSync(file) || JSON.stringify(JSON.parse(readFileSync(file, "utf8"))) !== JSON.stringify(built)) {
    problems.push("manifest.json does not match the files: run the manifest command");
  }
  return problems;
}

const ownDirectory = () => join(dirname(fileURLToPath(import.meta.url)), "..", "public", "audio", "prompts");

function main([command, argument, folder]) {
  if (command === "keys" && argument) {
    for (const line of readLines(argument)) {
      console.log(`${line.language}/${promptKey(line.language, line.text)}\t${promptText(line.text)}`);
    }
    return;
  }
  if (command === "manifest") {
    const directory = argument ?? ownDirectory();
    const manifest = buildManifest(directory);
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    console.log(`${Object.keys(manifest.lines).length} recorded lines`);
    return;
  }
  if (command === "check" && argument) {
    const lines = readLines(argument);
    const problems = checkRecordings(lines, folder ?? ownDirectory());
    for (const problem of problems) console.log(problem);
    console.log(problems.length ? `${problems.length} problem(s)` : `${lines.length} lines are recorded`);
    process.exitCode = problems.length ? 1 : 0;
    return;
  }
  console.error("Usage: prompt-audio.mjs keys <lines.json> | manifest [directory] | check <lines.json> [directory]");
  process.exitCode = 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
