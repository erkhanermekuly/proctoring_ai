import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// @ts-expect-error — скрипт сборки на чистом JS без деклараций типов.
import * as script from "../../scripts/prompt-audio.mjs";
import {
  EMPTY_MANIFEST,
  PROMPT_AUDIO_MANIFEST,
  approvedLine,
  loadManifest,
  localVoice,
  parseManifest,
  promptKey,
  promptText,
  recordedAudio,
  voiceSources,
  type DeviceVoice,
} from "./questionVoice";

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const QUESTION = "Почему после LEFT JOIN останется студент без работ?";
const VOICES: DeviceVoice[] = [
  { voiceURI: "Google русский", lang: "ru-RU", localService: false, default: true },
  { voiceURI: "Milena", lang: "ru-RU", localService: true },
  { voiceURI: "Irina", lang: "ru_RU", localService: true, default: true },
  { voiceURI: "Samantha", lang: "en-US", localService: true },
];
const sourceFiles = import.meta.glob("./*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

describe("question voice without an external service (plan P0-08)", () => {
  it("derives the same line key in the browser and in the build script", async () => {
    for (const [language, text] of [
      ["ru", QUESTION],
      ["kk", "  LEFT JOIN кезінде жұмысы жоқ\n студент неліктен қалады? "],
      ["ru", "и\u0306"],
    ] as const) {
      expect(promptText(text)).toBe(script.promptText(text));
      expect(await promptKey(language, text)).toBe(script.promptKey(language, text));
    }
    expect(await promptKey("ru", QUESTION)).toBe(sha("ru\n" + QUESTION));
    expect(await promptKey("ru", QUESTION)).not.toBe(await promptKey("kk", QUESTION));
    expect(await promptKey("ru", " " + QUESTION + "\n")).toBe(await promptKey("ru", QUESTION));
  });

  it("accepts only a closed manifest of same-origin files named after the line", () => {
    const key = sha("ru\nline");
    const line = { file: `ru/${key}.ogg`, sha256: sha("audio") };
    expect(parseManifest({ version: 1, lines: { [key]: line } }).lines).toEqual({ [key]: line });
    for (const broken of [
      { file: `https://cdn.example/${key}.ogg`, sha256: line.sha256 },
      { file: `../ru/${key}.ogg`, sha256: line.sha256 },
      { file: `ru/${sha("other")}.ogg`, sha256: line.sha256 },
      { file: `en/${key}.ogg`, sha256: line.sha256 },
      { file: `ru/${key}.exe`, sha256: line.sha256 },
      { file: line.file, sha256: "abc" },
      { file: line.file },
      null,
    ]) {
      expect(parseManifest({ version: 1, lines: { [key]: broken } }).lines).toEqual({});
    }
    expect(parseManifest({ version: 2, lines: { [key]: line } })).toBe(EMPTY_MANIFEST);
    expect(parseManifest(null)).toBe(EMPTY_MANIFEST);
    expect(parseManifest({ version: 1, lines: { short: line } }).lines).toEqual({});
  });

  it("treats a missing manifest as no recorded lines", async () => {
    const seen: [string, RequestInit | undefined][] = [];
    const absent = await loadManifest(async (input, init) => {
      seen.push([input, init]);
      return new Response("<html>", { status: 404 });
    });
    expect(absent).toBe(EMPTY_MANIFEST);
    expect(seen).toEqual([[PROMPT_AUDIO_MANIFEST, { mode: "same-origin", redirect: "error", credentials: "omit" }]]);
    expect(await loadManifest(() => Promise.reject(new Error("offline")))).toBe(EMPTY_MANIFEST);
    expect(await loadManifest(async () => new Response("<html>index</html>"))).toBe(EMPTY_MANIFEST);
  });

  it("ships a valid manifest", () => {
    const shipped = JSON.parse(
      readFileSync(join(__dirname, "..", "..", "public", "audio", "prompts", "manifest.json"), "utf8"),
    );
    expect(parseManifest(shipped)).toEqual(shipped);
  });

  it("never picks a voice processed outside the device", () => {
    expect(localVoice(VOICES, "ru")?.voiceURI).toBe("Irina");
    expect(localVoice(VOICES, "kk")).toBeNull();
    expect(localVoice([VOICES[0]], "ru")).toBeNull();
    expect(localVoice([{ voiceURI: "Aigul", lang: "kk-KZ", localService: true }], "kk")?.voiceURI).toBe("Aigul");
  });

  it("orders the sources: recorded line, own server (post-test only), device voice", async () => {
    const key = await promptKey("ru", QUESTION);
    const manifest = parseManifest({ version: 1, lines: { [key]: { file: `ru/${key}.ogg`, sha256: sha("a") } } });
    const plan = { key, manifest, voices: VOICES, language: "ru" as const };
    expect(voiceSources({ ...plan, serverPath: "/sessions/s/post-test/r/speech/1" })).toEqual([
      { kind: "RECORDED", url: `/audio/prompts/ru/${key}.ogg`, sha256: sha("a") },
      { kind: "SERVER", path: "/sessions/s/post-test/r/speech/1" },
      { kind: "DEVICE", voiceURI: "Irina" },
    ]);
    // Исследование: сервер вопрос не озвучивает.
    expect(voiceSources(plan).map((source) => source.kind)).toEqual(["RECORDED", "DEVICE"]);
    // Нет записи и нет голоса устройства — остаётся текст.
    expect(voiceSources({ key, manifest: EMPTY_MANIFEST, voices: [VOICES[0]], language: "kk" })).toEqual([]);
  });

  it("plays a recorded line only when its checksum matches", async () => {
    const bytes = new TextEncoder().encode("ogg bytes");
    const source = { kind: "RECORDED" as const, url: "/audio/prompts/ru/x.ogg", sha256: sha(bytes) };
    const signal = new AbortController().signal;
    const respond = async () => new Response(bytes, { headers: { "content-type": "audio/ogg" } });
    const blob = await recordedAudio(source, signal, respond);
    expect(blob.type).toBe("audio/ogg");
    expect(blob.size).toBe(bytes.byteLength);
    await expect(recordedAudio({ ...source, sha256: sha("other") }, signal, respond)).rejects.toThrow(
      "PROMPT_AUDIO_INTEGRITY",
    );
    await expect(
      recordedAudio(source, signal, async () => new Response("", { status: 404 })),
    ).rejects.toThrow("PROMPT_AUDIO_UNAVAILABLE");
  });

  it("builds the manifest from recorded files", () => {
    const directory = mkdtempSync(join(tmpdir(), "prompt-audio-"));
    const key = script.promptKey("kk", "Шеткі жағдайды қалай тексересіз?");
    mkdirSync(join(directory, "kk"));
    writeFileSync(join(directory, "kk", `${key}.ogg`), "OggS recorded");
    const manifest = script.buildManifest(directory);
    expect(manifest).toEqual({ version: 1, lines: { [key]: { file: `kk/${key}.ogg`, sha256: sha("OggS recorded") } } });
    expect(parseManifest(manifest)).toEqual(manifest);
    writeFileSync(join(directory, "kk", "notes.txt"), "x");
    expect(() => script.buildManifest(directory)).toThrow("Unexpected file");
  });

  it("refuses a file that is not sound of its format", () => {
    const directory = mkdtempSync(join(tmpdir(), "prompt-audio-"));
    mkdirSync(join(directory, "ru"));
    const file = (extension: string) => join(directory, "ru", `${sha("ru\nline")}.${extension}`);
    const wav = Buffer.from("RIFF\0\0\0\0WAVEfmt ");
    for (const [extension, bytes] of [
      ["ogg", wav],
      ["wav", Buffer.from("OggS")],
      ["mp3", Buffer.from("<html>")],
      ["m4a", Buffer.alloc(0)],
      ["wav", Buffer.concat([wav, Buffer.alloc(5 * 1024 * 1024)])],
    ] as const) {
      writeFileSync(file(extension), bytes);
      expect(() => script.buildManifest(directory), extension).toThrow("Not a usable");
      rmSync(file(extension));
    }
    writeFileSync(file("wav"), wav);
    expect(Object.keys(script.buildManifest(directory).lines)).toHaveLength(1);
  });

  it("compares the recordings with the list of lines", () => {
    const directory = mkdtempSync(join(tmpdir(), "prompt-audio-"));
    for (const language of ["ru", "kk"]) mkdirSync(join(directory, language));
    const lines = [
      { item: "E01", language: "ru", text: QUESTION },
      { item: "E01", language: "kk", text: "LEFT JOIN кезінде жұмысы жоқ студент неліктен қалады?" },
    ];
    const record = (language: string, text: string) =>
      writeFileSync(join(directory, language, `${script.promptKey(language, text)}.ogg`), "OggS " + text);
    const manifest = () =>
      writeFileSync(join(directory, "manifest.json"), JSON.stringify(script.buildManifest(directory)));
    for (const { language, text } of lines) record(language, text);
    expect(script.checkRecordings(lines, directory)).toEqual([expect.stringContaining("manifest.json does not match")]);
    manifest();
    expect(script.checkRecordings(lines, directory)).toEqual([]);
    // Текст изменили после записи: новой реплики нет, старая запись лишняя.
    const changed = [{ ...lines[0], text: QUESTION + " Объясните." }, lines[1]];
    expect(script.checkRecordings(changed, directory)).toEqual([
      expect.stringMatching(/^no recording: E01\.ru ru\//),
      expect.stringMatching(/^no such line: ru\//),
    ]);
    // Файл заменили после сборки манифеста.
    writeFileSync(join(directory, "ru", `${script.promptKey("ru", QUESTION)}.ogg`), "OggS another take");
    expect(script.checkRecordings(lines, directory)).toEqual([expect.stringContaining("manifest.json")]);
  });

  it("plays only the line approved in the study protocol", async () => {
    const key = await promptKey("ru", QUESTION);
    const file = `ru/${key}.ogg`;
    const manifest = parseManifest({ version: 1, lines: { [key]: { file, sha256: sha("replaced") } } });
    const plan = { key, manifest, voices: VOICES, language: "ru" as const };
    const approved = approvedLine({ file, sha256: sha("approved") });
    expect(voiceSources({ ...plan, approved })[0]).toEqual({
      kind: "RECORDED",
      url: "/audio/prompts/" + file,
      sha256: sha("approved"),
    });
    // Протокол без записи: файл с origin не подставляется вместо утверждённого.
    expect(voiceSources({ ...plan, approved: null }).map((source) => source.kind)).toEqual(["DEVICE"]);
    for (const broken of [null, {}, { file, sha256: "x" }, { file: "https://cdn.example/a.ogg", sha256: sha("a") }]) {
      expect(approvedLine(broken)).toBeNull();
    }
  });

  it("sends the question text nowhere", () => {
    for (const name of ["./questionVoice.ts", "./voicePlayback.ts"]) {
      expect(sourceFiles[name], name).not.toMatch(/XMLHttpRequest|WebSocket|sendBeacon|https?:\/\//);
      expect(sourceFiles[name], name).not.toMatch(/method:\s*["']POST/);
    }
    expect(sourceFiles["./voicePlayback.ts"]).toContain('if (voice.localService !== true) throw new Error("REMOTE_VOICE")');
  });
});
