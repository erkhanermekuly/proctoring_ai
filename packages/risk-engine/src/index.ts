/**
 * @proctoring/risk-engine — объяснимый мультимодальный Risk Engine (ТЗ §15).
 *
 * R(t) = clip( Σ w_i·s_i(t)·q_i(t) + Σ γ_ij·s_i(t)·s_j(t), 0, 1 )
 *
 * Принципы (ТЗ §1, §15):
 * - единичный сигнал не является доказанным нарушением;
 * - низкое качество снижает confidence, а не повышает риск;
 * - технические события отделены от academic risk;
 * - итоговый risk не является простой суммой событий;
 * - каждая версия правил и весов имеет version id, дату, автора.
 */
export * from './types';
export * from './profiles';
export * from './engine';
export { round6, compareStrings } from './round';
