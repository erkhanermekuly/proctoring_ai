/**
 * The author's personal bank «Вопросы экзаменов»: questions created or generated inside an
 * exam live there, so a teacher never needs the «Банк вопросов» section. Found by name among
 * the author's banks, created on first use.
 */
import type { QuestionBank } from "../types/exams";
import { request, sendJson } from "./http";

export interface PersonalBankNames {
  name: string;
  description: string;
}

export function findPersonalBank(banks: QuestionBank[], name: string, userId: string | undefined): QuestionBank | undefined {
  return banks.find((bank) => bank.name === name && (!bank.created_by || bank.created_by === userId));
}

export async function ensurePersonalBank(names: PersonalBankNames, userId: string | undefined): Promise<string> {
  const banks = await request<QuestionBank[]>("/question-banks");
  const own = findPersonalBank(banks, names.name, userId);
  if (own) return own.id;
  const created = await sendJson<QuestionBank>("/question-banks", "POST", names);
  return created.id;
}
