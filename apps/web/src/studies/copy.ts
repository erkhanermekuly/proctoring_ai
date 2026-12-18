import { useTranslation } from "react-i18next";
export function useCopy() {
  const { i18n } = useTranslation();
  const lang = i18n.language.startsWith("kk") ? 1 : i18n.language.startsWith("en") ? 2 : 0;
  return (ru: string, kk: string, en: string) => [ru, kk, en][lang];
}
export const states: Record<string, [string, string, string]> = {
  DRAFT: ["Черновик", "Жоба", "Draft"],
  REVIEW: ["На проверке", "Тексерілуде", "In review"],
  FROZEN: ["Зафиксировано", "Бекітілді", "Frozen"],
  MAIN: ["Основная выборка открыта", "Негізгі іріктеме ашық", "Main sample open"],
  PILOT: ["Пилот открыт", "Пилот ашық", "Pilot open"],
  CLOSED: ["Закрыто", "Жабық", "Closed"],
  TEST: ["Тест", "Тест", "Test"],
  DIALOGUE: ["Диалог", "Диалог", "Dialogue"],
  SCORE: ["Оценка диалога", "Диалогты бағалау", "Score dialogue"],
  PREDICTED: ["Прогноз зафиксирован", "Болжам бекітілді", "Prediction locked"],
  PRACTICE: ["Практическая работа", "Практикалық жұмыс", "Practical task"],
  RATE: ["Независимая оценка", "Тәуелсіз баға", "Blind rating"],
  ARBITRATE: ["Арбитраж", "Төрелік", "Adjudication"],
  REVIEWED: ["Проверено", "Тексерілді", "Reviewed"],
  FEEDBACK: ["Материалы", "Материалдар", "Materials"],
  FOLLOWUP: ["Повторная работа доступна", "Қайталау қолжетімді", "Follow-up ready"],
  REPEAT: ["Повторная работа", "Қайталау", "Follow-up"],
  DONE: ["Завершено", "Аяқталды", "Completed"],
  MISSING: ["Нет данных", "Дерек жоқ", "Missing"],
  WITHDRAWN: ["Участие прекращено", "Қатысу тоқтатылды", "Withdrawn"],
  UNASSIGNED: ["Ожидает экспертов", "Сарапшыларды күтуде", "Waiting for reviewers"],
};
