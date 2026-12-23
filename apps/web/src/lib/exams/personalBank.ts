/**
 * The author's personal bank «Вопросы экзаменов»: questions created or generated inside an
 * exam live there, so a teacher never needs the «Банк вопросов» section. Found by name among
 * the author's banks, created on first use.
 *
 * Bank names are unique in the whole organization, and a colleague's bank is not visible: when
 * the plain name is taken, the bank gets the author's mark, «Вопросы экзаменов (1a2b3c4d)».
 */
import { ApiError } from "../../api";
import type { QuestionBank } from "../types/exams";
import { request, sendJson } from "./http";

export interface PersonalBankNames {
  name: string;
  description: string;
}

export function markedBankName(name: string, userId: string): string {
  return `${name} (${userId.slice(0, 8)})`;
}

export function findPersonalBank(banks: QuestionBank[], name: string, userId: string | undefined): QuestionBank | undefined {
  const own = banks.filter((bank) => !bank.created_by || bank.created_by === userId);
  return own.find((bank) => bank.name === name) ?? (userId ? own.find((bank) => bank.name === markedBankName(name, userId)) : undefined);
}

export async function ensurePersonalBank(names: PersonalBankNames, userId: string | undefined): Promise<string> {
  const find = async () => findPersonalBank(await request<QuestionBank[]>("/question-banks"), names.name, userId);
  const own = await find();
  if (own) return own.id;
  try {
    return (await sendJson<QuestionBank>("/question-banks", "POST", names)).id;
  } catch (cause) {
    if (!userId || !(cause instanceof ApiError) || cause.code !== "QUESTION_BANK_EXISTS") throw cause;
  }
  // Taken: by this author in another tab, or by a colleague.
  const appeared = await find();
  if (appeared) return appeared.id;
  return (await sendJson<QuestionBank>("/question-banks", "POST", { ...names, name: markedBankName(names.name, userId) })).id;
}
