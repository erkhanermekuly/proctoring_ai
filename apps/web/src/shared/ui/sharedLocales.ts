/** Строки общих компонентов (RiskExplanation, SessionTimeline, графики) — namespace `shared`, ru/kk/en (ТЗ §27). */
import { registerBundle } from '@/shared/i18n';

registerBundle('shared', {
  ru: {
    riskx: { reference: 'Момент оценки', referenceNow: 'текущее значение', referencePeak: 'момент максимума', raw: 'До сглаживания', peak: 'Пик', signal: 'Сигнал', s: 'Сигнал s', q: 'Качество q', w: 'Вес w', contribution: 'Вклад', events: 'Событий', pair: 'Сочетание', gamma: 'Усиление γ', excluded: 'Исключено инцидентов (отклонены при review): {{n}}', evidenceTrigger: 'Порог записи evidence достигнут', profileName: 'Название', updated: 'Обновлено', noInteractions: 'Сочетаний независимых сигналов не обнаружено', qualityNote: 'Низкое качество сигнала снижает confidence и вклад, а не повышает риск', unavailable: 'Объяснение risk score недоступно' },
    timeline: { kinds: { event: 'Событие', incident: 'Инцидент', review: 'Review', media: 'Evidence', status: 'Статус', message: 'Сообщение' }, filter: 'Показывать', empty: 'Событий нет', duration: 'длительность {{d}}', details: 'Подробнее', confidence: 'conf', quality: 'q' },
    chart: { noData: 'Данных для графика нет', score: 'Risk score', technical: 'Технические проблемы', time: 'Время', table: 'Таблица данных', value: 'Значение', label: 'Категория' },
  },
  kk: {
    riskx: { reference: 'Бағалау сәті', referenceNow: 'ағымдағы мән', referencePeak: 'ең жоғары сәт', raw: 'Тегістеуге дейін', peak: 'Шың', signal: 'Сигнал', s: 'Сигнал s', q: 'Сапа q', w: 'Салмақ w', contribution: 'Үлес', events: 'Оқиғалар', pair: 'Үйлесім', gamma: 'Күшейту γ', excluded: 'Шығарылған инциденттер (review кезінде қабылданбаған): {{n}}', evidenceTrigger: 'Evidence жазу шегіне жетті', profileName: 'Атауы', updated: 'Жаңартылды', noInteractions: 'Тәуелсіз сигналдардың үйлесімі табылмады', qualityNote: 'Сигналдың төмен сапасы тәуекелді емес, сенімділік пен үлесті төмендетеді', unavailable: 'Risk score түсіндірмесі қолжетімсіз' },
    timeline: { kinds: { event: 'Оқиға', incident: 'Инцидент', review: 'Review', media: 'Evidence', status: 'Күй', message: 'Хабарлама' }, filter: 'Көрсету', empty: 'Оқиғалар жоқ', duration: 'ұзақтығы {{d}}', details: 'Толығырақ', confidence: 'conf', quality: 'q' },
    chart: { noData: 'График үшін дерек жоқ', score: 'Risk score', technical: 'Техникалық мәселелер', time: 'Уақыт', table: 'Деректер кестесі', value: 'Мән', label: 'Санат' },
  },
  en: {
    riskx: { reference: 'Evaluated at', referenceNow: 'current value', referencePeak: 'peak moment', raw: 'Before smoothing', peak: 'Peak', signal: 'Signal', s: 'Signal s', q: 'Quality q', w: 'Weight w', contribution: 'Contribution', events: 'Events', pair: 'Combination', gamma: 'Gain γ', excluded: 'Incidents excluded (rejected at review): {{n}}', evidenceTrigger: 'Evidence recording threshold reached', profileName: 'Name', updated: 'Updated', noInteractions: 'No combinations of independent signals detected', qualityNote: 'Low signal quality lowers confidence and contribution; it never raises risk', unavailable: 'Risk score explanation is not available' },
    timeline: { kinds: { event: 'Event', incident: 'Incident', review: 'Review', media: 'Evidence', status: 'Status', message: 'Message' }, filter: 'Show', empty: 'No events', duration: 'duration {{d}}', details: 'Details', confidence: 'conf', quality: 'q' },
    chart: { noData: 'No data for the chart', score: 'Risk score', technical: 'Technical issues', time: 'Time', table: 'Data table', value: 'Value', label: 'Category' },
  },
});
