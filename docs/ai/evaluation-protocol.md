# Протокол научной оценки AI-прокторинга (ТЗ §37, §29 «AI quality», §31)

Цель — воспроизводимо измерять качество детекторов, Risk Engine и человеко-машинного процесса до включения версии модели/профиля в production и в исследовательских целях. Все измерения привязаны к версиям: `ai_model_versions.version`, `ai_profiles.version`, `rule_version` (ADR-007) и сохраняются в `ai_model_versions.metrics`.

## 1. Данные

| Набор | Состав | Разметка | Хранение |
|---|---|---|---|
| **D-lab** (постановочный) | сценарии по каталогу событий: телефон/книга/второе устройство/наушники, второй человек, уход из кадра, повороты головы, речь, переключение вкладок; варьируются освещение (3 уровня), камеры (встроенная/внешняя), устройства (GPU/WebGPU, CPU/WASM), фон | покадровая и событийная (start/end, тип), 2 разметчика | MinIO bucket `exports` (research), вне retention evidence |
| **D-field** (реальные экзамены) | обезличенные события + evidence-клипы сессий с согласием на исследование (scope `research` в consent) | решения review (`incident_reviews`), апелляции | с retention и аудитом доступа |
| **D-device** | матрица устройств/браузеров/GPU/WASM (§29 Browser) | телеметрия `client_info`, `sensor_status`, FPS, latency | `exam_sessions.client_info`, Prometheus |

Требования: разметка по инструкции с нейтральными определениями событий (совпадают с `description_ru` каталога); согласие субъектов; разделение train/validation не требуется для внешних предобученных моделей, но валидационный набор организации не используется для настройки порогов, применяемых на нём же (отдельный tuning-набор).

## 2. Метрики по детекторам (event-level)

Для каждого `detector`/`event_type`: сопоставление предсказанных и размеченных событий по IoU временных интервалов ≥ 0.5 (или пересечение ≥ 1 с для коротких событий).

| Метрика | Формула | Где сохраняется |
|---|---|---|
| Precision | TP / (TP + FP) | `metrics.precision` |
| Recall | TP / (TP + FN) | `metrics.recall` |
| F1 | 2PR / (P + R) | `metrics.f1` |
| FPR | FP / (FP + TN) — TN считаются по окнам 10 с без события | `metrics.fpr` |
| FNR | FN / (FN + TP) | `metrics.fnr` |
| Latency обнаружения | `started_at_pred − started_at_true` (медиана, p95) | `metrics.detection_latency_ms` |

Отдельно для `face_embedder`: TAR@FAR (0.1 %, 1 %), FMR/FNMR при действующем `threshold`, по подгруппам (§37 fairness).

## 3. Session-level метрики

- Сессия «с нарушением» — размечена экспертами/комиссией; предсказание — `session_risk.level ∈ {medium, high}` или наличие CONFIRMED-инцидента. Считаются Precision/Recall/F1, ROC-AUC по `peak_score`.
- Калибровка: reliability diagram `score` vs доля подтверждённых инцидентов; выбор `levels.medium/high` профиля по целевому FPR.

## 4. Сравнительные эксперименты (§37)

| Эксперимент | Метод | Ожидаемый вывод |
|---|---|---|
| **Single-signal vs multimodal fusion** | Risk Engine с одним сигналом (остальные `disabled_signals`) vs полный профиль; `POST /risk/preview` на одних и тех же событиях | вклад γ-взаимодействий и объединения сигналов в session-level F1 |
| **Эффект temporal smoothing** | `confirmation_multiplier` 0 vs профиль; `smoothing_alpha` 1.0 (без EMA) vs профиль; сравнение FPR событий и числа инцидентов | снижение FP при сохранении Recall; задержка обнаружения |
| **Individual calibration gaze/head pose** | с калибровкой при system check vs фиксированные пороги углов | FPR HEAD_AWAY/GAZE_AWAY по пользователям с разной геометрией камеры |
| **Inference latency WebGPU vs WASM** | D-device: `ai_backend`, время inference на кадр, FPS | таблица по классам устройств; доля fallback |
| **CPU/GPU load и FPS** | `sensor_status.ai_fps`, загрузка CPU (performance API), температура/троттлинг | границы адаптивного FPS 2–10 |
| **Storage: full recording vs event-based** | объём full-recording (расчётно по битрейту) vs сумма `media_files.size_bytes` на сессию | коэффициент экономии по профилям Low/Balanced/Strict |
| **Agreement AI ↔ human review** | доля CONFIRMED среди инцидентов по типам/severity; Cohen's κ между «AI high» и решением | `session_risk.confirmed_incidents / rejected_incidents` |
| **Inter-rater agreement прокторов** | двойной review выборки инцидентов; Cohen's κ / Krippendorff's α | надёжность разметки и инструкции |
| **Fairness/bias** | метрики п.2–3 по подгруппам (пол, возраст, тон кожи по шкале, очки/головной убор, класс устройства, освещение); разница FPR/FNR между группами, equalized odds | выявление групп с повышенным FPR; корректировка порогов/профилей, accommodations |

## 5. Процедура релиза версии модели/профиля

1. Измерить метрики п.2–4 на D-lab и D-field для кандидата; заполнить `ai_model_versions.metrics` (JSON: precision, recall, f1, fpr, fnr, latency, per-subgroup) и `notes` (датасет, дата, версия протокола).
2. Сравнить с активной версией; критерии допуска: F1 не ниже, FPR по ключевым классам (PHONE_DETECTED, MULTIPLE_FACES, IDENTITY_MISMATCH) не выше, разница FPR между подгруппами ≤ заданного порога организации.
3. Прогнать golden-векторы `vectors.json` (паритет TS/Python) при изменении профиля/правил.
4. Пилот на ограниченной группе экзаменов (профиль Low или Recorded Review), сбор agreement.
5. Активация версии (`is_active`), обновление [model-cards.md](model-cards.md); старые сессии сохраняют свои версии (ADR-014).

## 6. Отчётность

Отчёт оценки содержит: версии (модели, профиль, `rule_version`, контракты), описание данных и разметки, таблицы метрик с доверительными интервалами (bootstrap, 95 %), результаты сравнительных экспериментов, анализ fairness, известные ограничения, решение о допуске. Хранится в `docs/ai/reports/<date>-<version>.md` и в bucket `exports`.
