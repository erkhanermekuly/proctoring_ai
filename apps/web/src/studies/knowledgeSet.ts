import type { Bank, Item } from "./types";

/**
 * Комплект заданий K в редакторе методики. Сервер проверяет те же правила при сохранении
 * (apps/api/app/studies/bank.py): версия, оба языка, семейство, назначение и статус
 * пригодности у каждого задания; K считается только по пригодным заданиям.
 */
export const LANGUAGES = ["ru", "kk"] as const;
/** Одно задание не комплект; само число утверждают рецензенты вместе с протоколом. */
export const MIN_KNOWLEDGE = 2;
/** На что указывает рекомендация: слабейший критерий E, A, T или R, когда слабого нет. */
export const FOCI = ["E", "A", "T", "R"] as const;

/** Ссылка на лекцию по виду ошибки; создаётся при первом вводе (старый банк её не содержит). */
export function reference(bank: Bank, focus: string) {
  bank.references ??= {};
  return (bank.references[focus] ??= { section: "", page: "" });
}

export type KnowledgeSummary = {
  total: number;
  valid: number;
  families: Record<string, number>;
  difficulty: Record<string, number>;
};

export const isKnowledge = (code: string) => /^K(?!00)\d{2}$/.test(code);

export function purposeOf(code: string): NonNullable<Item["purpose"]> {
  if (code.startsWith("K")) return "KNOWLEDGE";
  if (code.endsWith("-C")) return "CLARIFICATION";
  if (code === "P01") return "PRACTICE";
  if (code === "F01") return "FOLLOWUP";
  return "DIALOGUE";
}

export const knowledgeCodes = (bank: Bank) => Object.keys(bank.items).filter(isKnowledge).sort();

const count = (values: string[]) => {
  const out: Record<string, number> = {};
  for (const value of [...values].sort()) out[value] = (out[value] ?? 0) + 1;
  return out;
};

export function knowledgeSummary(bank: Bank): KnowledgeSummary {
  const rows = knowledgeCodes(bank).map((code) => bank.items[code]);
  const valid = rows.filter((row) => row.valid === true);
  return {
    total: rows.length,
    valid: valid.length,
    families: count(valid.map((row) => row.family)),
    difficulty: count(valid.map((row) => String(row.difficulty))),
  };
}

/** Назначение и языки задаёт код задания; отозвать можно только задание K. */
export function normalizeBank(bank: Bank): Bank {
  const next = structuredClone(bank);
  for (const [code, row] of Object.entries(next.items)) {
    row.purpose = purposeOf(code);
    row.languages = [...LANGUAGES];
    row.valid = isKnowledge(code) ? row.valid === true : true;
    row.version = (row.version ?? "").trim();
  }
  return next;
}

const token = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

/** Пустые обязательные поля заданий. */
export function missingFields(bank: Bank): string[] {
  const missing: string[] = [];
  for (const [code, row] of Object.entries(bank.items))
    for (const key of ["ru", "kk", "family", "version"] as const)
      if (!token(row[key] ?? "")) missing.push(code + "." + key);
  return missing;
}

/** Повтор — одинаковый текст. Семейство у нескольких заданий K общее и повтором не считается. */
export function duplicateTexts(bank: Bank): string[] {
  const seen = new Map<string, string>();
  const duplicate: string[] = [];
  for (const [code, row] of Object.entries(bank.items))
    for (const key of LANGUAGES) {
      const value = token(row[key]);
      if (!value) continue;
      const id = key + ":" + value;
      if (seen.has(id)) duplicate.push(seen.get(id) + " / " + code + " · " + key);
      seen.set(id, code);
    }
  return duplicate;
}

export function nextKnowledgeCode(bank: Bank): string | null {
  for (let n = 1; n <= 99; n++) {
    const code = "K" + String(n).padStart(2, "0");
    if (!(code in bank.items)) return code;
  }
  return null;
}

/** Новое задание K: пустые тексты, статус «не пригодно», пока методист его не утвердит. */
export function addKnowledgeItem(bank: Bank, version: string): { bank: Bank; code: string } | null {
  const code = nextKnowledgeCode(bank);
  if (!code) return null;
  const next = structuredClone(bank);
  const items: Bank["items"] = {};
  const fresh: Item = {
    ru: "",
    kk: "",
    key: "",
    family: "",
    difficulty: 2,
    avoid: "SQL",
    version,
    languages: [...LANGUAGES],
    purpose: "KNOWLEDGE",
    valid: false,
    choices: [],
  };
  // Задания K идут первыми и по порядку кодов — в этом порядке их получает участник.
  const codes = [...knowledgeCodes(next), code].sort();
  for (const id of codes) items[id] = id === code ? fresh : next.items[id];
  for (const [id, row] of Object.entries(next.items)) if (!isKnowledge(id)) items[id] = row;
  next.items = items;
  return { bank: next, code };
}

export function removeKnowledgeItem(bank: Bank, code: string): Bank {
  if (!isKnowledge(code) || knowledgeCodes(bank).length <= 1) return bank;
  const next = structuredClone(bank);
  delete next.items[code];
  return next;
}
