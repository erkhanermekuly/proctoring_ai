import { describe, expect, it } from "vitest";

// @ts-expect-error — скрипт сборки на чистом JS без деклараций типов.
import * as script from "../../scripts/prompt-audio.mjs";
import { EMPTY_MANIFEST } from "../speech/questionVoice";
import type { Bank } from "./types";
import { linesOf, recordingSheet } from "./voiceLinesModel";

const item = (ru: string, kk: string) => ({ ru, kk, key: "SECRET-KEY", family: "f", difficulty: 1, avoid: "a" });
const bank = {
  items: {
    K01: item("Тест", "Тест"),
    "E01-C": item("Обоснуйте результат.", "Нәтижені негіздеңіз."),
    E01: item("  Почему останется\nстудент? ", "Студент неліктен қалады?"),
    P01: item("Работа", "Жұмыс"),
    T01: item("Выведите преподавателей.", "Оқытушыларды көрсетіңіз."),
  },
} as unknown as Bank;

describe("voice lines of a study protocol (plan HYB-08)", () => {
  it("lists the questions and clarifications of the dialogue in both languages", async () => {
    const lines = await linesOf(bank, EMPTY_MANIFEST);
    expect(lines.map((line) => `${line.item}.${line.language}`)).toEqual([
      "E01.ru",
      "E01.kk",
      "E01-C.ru",
      "E01-C.kk",
      "T01.ru",
      "T01.kk",
    ]);
    expect(lines.every((line) => line.recorded === null)).toBe(true);
    const recorded = { file: `ru/${lines[0].key}.ogg`, sha256: "a".repeat(64) };
    const [first, second] = await linesOf(bank, { version: 1, lines: { [lines[0].key]: recorded } });
    expect(first.recorded).toEqual(recorded);
    expect(second.recorded).toBeNull();
  });

  it("gives the reader the text and the file name without the reference answer", async () => {
    const sheet = recordingSheet(await linesOf(bank, EMPTY_MANIFEST));
    expect(sheet).not.toContain("SECRET-KEY");
    const rows = JSON.parse(sheet) as { item: string; language: string; text: string; file: string }[];
    expect(rows[0].text).toBe("Почему останется студент?");
    for (const row of rows) expect(row.file).toBe(`${row.language}/${script.promptKey(row.language, row.text)}`);
  });
});
