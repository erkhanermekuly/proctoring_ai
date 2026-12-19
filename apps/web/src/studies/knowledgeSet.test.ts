import { describe, expect, it } from "vitest";
import {
  FOCI,
  addKnowledgeItem,
  duplicateTexts,
  isKnowledge,
  knowledgeCodes,
  knowledgeSummary,
  missingFields,
  nextKnowledgeCode,
  normalizeBank,
  purposeOf,
  reference,
  removeKnowledgeItem,
} from "./knowledgeSet";
import type { Bank, Item } from "./types";

const item = (code: string, extra: Partial<Item> = {}): Item => ({
  ru: "Вопрос " + code,
  kk: "Сұрақ " + code,
  key: "1",
  family: "join-type",
  difficulty: 2,
  avoid: "SQL",
  version: "draft-1",
  languages: ["ru", "kk"],
  purpose: purposeOf(code),
  valid: true,
  ...extra,
});

const bank = (items: Record<string, Item>): Bank => ({
  code: "SQL.JOIN.01",
  level: "L1",
  source: "s",
  section: "§",
  outcome: { ru: "o", kk: "o" },
  lesson: { ru: "l", kk: "l" },
  rubric: {},
  items,
});

const sample = () =>
  bank({
    K01: item("K01"),
    K02: item("K02", { family: "null-fill", difficulty: 1 }),
    K03: item("K03", { valid: false }),
    E01: item("E01", { family: "explain" }),
    "E01-C": item("E01-C", { family: "explain" }),
    P01: item("P01", { family: "practice" }),
    F01: item("F01", { family: "practice" }),
  });

describe("комплект заданий K", () => {
  it("назначение задания следует из его кода", () => {
    expect(["K07", "E01", "A01-C", "P01", "F01"].map(purposeOf)).toEqual([
      "KNOWLEDGE",
      "DIALOGUE",
      "CLARIFICATION",
      "PRACTICE",
      "FOLLOWUP",
    ]);
    expect(["K01", "K99", "K00", "K1", "E01", "K01-C"].map(isKnowledge)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("сводка считает только пригодные задания", () => {
    expect(knowledgeSummary(sample())).toEqual({
      total: 3,
      valid: 2,
      families: { "join-type": 1, "null-fill": 1 },
      difficulty: { "1": 1, "2": 1 },
    });
  });

  it("общее семейство не считается повтором, одинаковый текст — считается", () => {
    const data = sample();
    data.items.K03.family = "join-type";
    expect(duplicateTexts(data)).toEqual([]);
    data.items.K03.kk = data.items.K01.kk.toUpperCase() + "!";
    expect(duplicateTexts(data)).toEqual(["K01 / K03 · kk"]);
  });

  it("пустые версия, семейство и тексты видны до сохранения", () => {
    const data = sample();
    data.items.K02.version = " ";
    data.items.E01.ru = "";
    delete data.items.K03.version;
    expect(missingFields(data)).toEqual(["K02.version", "K03.version", "E01.ru"]);
  });

  it("сохранение проставляет назначение и языки; отозвать можно только задание K", () => {
    const data = sample();
    delete data.items.K01.valid;
    data.items.E01.valid = false;
    data.items.P01.purpose = "KNOWLEDGE";
    delete data.items.F01.languages;
    const saved = normalizeBank(data);
    expect(saved.items.K01.valid).toBe(false);
    expect(saved.items.K03.valid).toBe(false);
    expect(saved.items.E01.valid).toBe(true);
    expect(saved.items.P01.purpose).toBe("PRACTICE");
    expect(saved.items.F01.languages).toEqual(["ru", "kk"]);
    // Исходный банк не меняется.
    expect(data.items.E01.valid).toBe(false);
  });

  it("новое задание получает свободный код, встаёт по порядку и не входит в K до утверждения", () => {
    const data = sample();
    delete data.items.K02;
    expect(nextKnowledgeCode(data)).toBe("K02");
    const added = addKnowledgeItem(data, "draft-2")!;
    expect(added.code).toBe("K02");
    expect(Object.keys(added.bank.items)).toEqual(["K01", "K02", "K03", "E01", "E01-C", "P01", "F01"]);
    expect(added.bank.items.K02).toMatchObject({ valid: false, version: "draft-2", purpose: "KNOWLEDGE" });
    expect(knowledgeSummary(added.bank).valid).toBe(1);
    expect(Object.keys(data.items)).not.toContain("K02");
  });

  it("ссылка на лекцию создаётся в банке, где её ещё нет", () => {
    const data = sample();
    expect(data.references).toBeUndefined();
    reference(data, "T").page = "12–14";
    reference(data, "T").section = "§ 2.3";
    expect(data.references).toEqual({ T: { section: "§ 2.3", page: "12–14" } });
    expect([...FOCI]).toEqual(["E", "A", "T", "R"]);
  });

  it("удаляется только задание K и не последнее", () => {
    const data = sample();
    expect(removeKnowledgeItem(data, "E01")).toBe(data);
    const two = removeKnowledgeItem(data, "K03");
    expect(knowledgeCodes(two)).toEqual(["K01", "K02"]);
    const one = removeKnowledgeItem(two, "K02");
    expect(removeKnowledgeItem(one, "K01")).toBe(one);
  });
});
