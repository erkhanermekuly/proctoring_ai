import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// @ts-expect-error — скрипт сборки на чистом JS без деклараций типов.
import * as script from "../../scripts/prompt-audio.mjs";
import {
  EMPTY_MANIFEST,
  PROMPT_AUDIO_MANIFEST,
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
    writeFileSync(join(directory, "kk", `${key}.ogg`), "recorded");
    const manifest = script.buildManifest(directory);
    expect(manifest).toEqual({ version: 1, lines: { [key]: { file: `kk/${key}.ogg`, sha256: sha("recorded") } } });
    expect(parseManifest(manifest)).toEqual(manifest);
    writeFileSync(join(directory, "kk", "notes.txt"), "x");
    expect(() => script.buildManifest(directory)).toThrow("Unexpected file");
  });

  it("sends the question text nowhere", () => {
    for (const name of ["./questionVoice.ts", "./voicePlayback.ts"]) {
      expect(sourceFiles[name], name).not.toMatch(/XMLHttpRequest|WebSocket|sendBeacon|https?:\/\//);
      expect(sourceFiles[name], name).not.toMatch(/method:\s*["']POST/);
    }
    expect(sourceFiles["./voicePlayback.ts"]).toContain('if (voice.localService !== true) throw new Error("REMOTE_VOICE")');
  });
});
