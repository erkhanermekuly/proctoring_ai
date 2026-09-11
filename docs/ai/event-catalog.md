# Каталог событий прокторинга (ТЗ §13, §14, §34; `packages/contracts/events.json` v1.0.0)

> Сгенерировано из `events.json` и `profiles.json` (`rule_version rules-1.0.0`). Каталог — единственный источник допустимых `event_type` для клиента (`EventType` в `@proctoring/contracts`), сервера (`ClientEventIn.event_type` валидируется по `event_index()`) и Risk Engine (`signal_for_event_type`).

Категория `technical` означает: событие не участвует в academic risk, считается в `technical_score` и не является нарушением (§15, §23). `severity` — значение по умолчанию; `severity_range` — допустимые значения, которые клиент/проктор может задать явно (для `PROCTOR_MANUAL` severity задаётся проктором).

> **ADR-022 (логика OpenProctorAI).** Клиентские AI-нарушения приходят мгновенными событиями (`started_at = ended_at`,
> `payload.phase = instant`) с `payload.op_type` — исходным типом OpenProctorAI (`phone_detected`, `object_detected`,
> `multiple_faces`, `face_substitution`, `face_missing`, `gaze_away`, `voice_detected`, `tab_switch`) и `payload.details`
> (класс предмета, причина). Сервер добавляет `severity_score` (1–5, технические — 0; таблица — в [risk-engine.md](risk-engine.md)).
> Столбец «Signal» и confirmation ниже относятся к пакету `risk-engine` и на score больше не влияют.

## Семейства (`families`)

| Family | Событий | Типы |
|---|---|---|
| `face` | 3 | `FACE_MISSING`, `MULTIPLE_FACES`, `IDENTITY_MISMATCH` |
| `attention` | 2 | `HEAD_AWAY`, `GAZE_AWAY` |
| `objects` | 4 | `PHONE_DETECTED`, `BOOK_PAPER_DETECTED`, `SECOND_DEVICE_DETECTED`, `HEADPHONES_DETECTED` |
| `audio` | 2 | `VOICE_ACTIVITY`, `MULTIPLE_SPEAKERS` |
| `browser_focus` | 3 | `TAB_HIDDEN`, `WINDOW_BLUR`, `FULLSCREEN_EXIT` |
| `screen` | 2 | `SCREEN_SHARE_STOP`, `SCREEN_TRACK_ENDED` |
| `input` | 1 | `COPY_PASTE` |
| `device` | 2 | `CAMERA_LOST`, `MIC_LOST` |
| `network` | 1 | `NETWORK_LOST` |
| `quality` | 1 | `SCENE_QUALITY_LOW` |
| `manual` | 1 | `PROCTOR_MANUAL` |

## События

| event_type | Смысл (ru) | Category | Severity (default / допустимые) | Source | Detector | Family | Signal | ТЗ |
|---|---|---|---|---|---|---|---|---|
| `FACE_MISSING` | Лицо отсутствует дольше порога | academic | medium / medium | `client_ai` | `face_presence` | `face` | `face_missing` | §34 |
| `MULTIPLE_FACES` | В кадре несколько лиц (temporal confirmation) | academic | high / high | `client_ai` | `multiple_faces` | `face` | `multiple_faces` | §34 |
| `IDENTITY_MISMATCH` | Периодическая проверка личности не совпала | academic | high / high | `client_ai` | `identity_drift` | `face` | `identity_mismatch` | §34 |
| `HEAD_AWAY` | Длительный поворот головы | academic | low / low, medium | `client_ai` | `head_pose` | `attention` | `head_away` | §34 |
| `GAZE_AWAY` | Длительный взгляд вне зоны (слабый вспомогательный сигнал) | academic | low / low | `client_ai` | `gaze_proxy` | `attention` | `gaze_away` | §34 |
| `PHONE_DETECTED` | Телефон подтверждён (не по одному кадру) | academic | high / high | `client_ai` | `phone_object` | `objects` | `phone` | §34 |
| `BOOK_PAPER_DETECTED` | Запрещённый материал (книга, бумага) | academic | medium / medium, high | `client_ai` | `phone_object` | `objects` | `book_paper` | §34 |
| `SECOND_DEVICE_DETECTED` | Ноутбук / второе устройство (расширение по ТЗ §13) | academic | high / medium, high | `client_ai` | `phone_object` | `objects` | `second_device` | §13 |
| `HEADPHONES_DETECTED` | Наушники (расширение по ТЗ §13) | academic | medium / low, medium | `client_ai` | `phone_object` | `objects` | `headphones` | §13 |
| `VOICE_ACTIVITY` | Речь | academic | low / low, medium | `client_ai` | `voice_activity` | `audio` | `voice_activity` | §34 |
| `MULTIPLE_SPEAKERS` | Вероятны несколько говорящих | academic | medium / medium, high | `client_ai` | `multiple_speakers` | `audio` | `multiple_speakers` | §34 |
| `TAB_HIDDEN` | Вкладка скрыта | academic | medium / medium | `client_browser` | `browser_guard` | `browser_focus` | `tab_hidden` | §14, §34 |
| `WINDOW_BLUR` | Окно потеряло фокус | academic | low / low, medium | `client_browser` | `browser_guard` | `browser_focus` | `window_blur` | §14, §34 |
| `FULLSCREEN_EXIT` | Выход из fullscreen | academic | medium / medium | `client_browser` | `browser_guard` | `browser_focus` | `fullscreen_exit` | §14, §34 |
| `SCREEN_SHARE_STOP` | Screen share остановлен | academic | high / high | `client_browser` | `browser_guard` | `screen` | `screen_share_stop` | §14, §34 |
| `SCREEN_TRACK_ENDED` | Трек экрана завершился (технически) | technical | medium / medium | `client_browser` | `browser_guard` | `screen` | `screen_track_ended` | §14 |
| `COPY_PASTE` | Копирование/вставка в запрещённом режиме | academic | medium / low, medium | `client_browser` | `browser_guard` | `input` | `copy_paste` | §14 |
| `CAMERA_LOST` | Камера потеряна | technical | high / high | `client_sensor` | `sensor_guard` | `device` | `camera_lost` | §14, §34 |
| `MIC_LOST` | Микрофон потерян | technical | low / low | `client_sensor` | `sensor_guard` | `device` | `mic_lost` | §14, §34 |
| `NETWORK_LOST` | Сеть потеряна (не является нарушением, ТЗ §23) | technical | low / low | `client_sensor` | `sensor_guard` | `network` | `network_lost` | §14, §23, §34 |
| `SCENE_QUALITY_LOW` | Плохое освещение / blur / низкий FPS — снижает confidence, не повышает риск | technical | low / low | `client_ai` | `scene_quality` | `quality` | `scene_quality_low` | §13, §15 |
| `PROCTOR_MANUAL` | Ручной incident проктора (severity задаётся) | academic | medium / low, medium, high | `proctor` | `manual` | `manual` | `proctor_manual` | §9, §34 |

## Соответствие таблице ТЗ §34

Все 17 типов §34 присутствуют (`FACE_MISSING … PROCTOR_MANUAL`). Расширения по §13/§14: `SECOND_DEVICE_DETECTED`, `HEADPHONES_DETECTED` (объекты из §13), `SCREEN_TRACK_ENDED`, `COPY_PASTE` (события §14), `SCENE_QUALITY_LOW` (scene quality §13, техническое). Severity `technical/high` для `CAMERA_LOST` из §34 выражена как `category: technical`, `severity: high`.

## Параметры сигналов в Risk Engine (`profiles.json`)

`saturation_seconds` — длительность, при которой сигнал достигает s = 1; `confirmation_seconds` — минимальная длительность для temporal confirmation (умножается на `confirmation_multiplier` профиля: Low 1.5, Balanced 1.0, Strict 0.75). Веса `w` — по профилям; технические сигналы используют `technical_weights` (одинаковы во всех профилях).

| Signal | Category | Saturation, с | Confirmation, с | w Low | w Balanced | w Strict |
|---|---|---|---|---|---|---|
| `face_missing` | academic | 20 | 3.0 | 0.25 | 0.35 | 0.45 |
| `multiple_faces` | academic | 5 | 1.5 | 0.45 | 0.6 | 0.75 |
| `identity_mismatch` | academic | 1 | 0.0 | 0.55 | 0.7 | 0.85 |
| `head_away` | academic | 15 | 4.0 | 0.1 | 0.2 | 0.3 |
| `gaze_away` | academic | 30 | 6.0 | 0.0 | 0.08 | 0.12 |
| `phone` | academic | 3 | 2.0 | 0.55 | 0.7 | 0.85 |
| `book_paper` | academic | 5 | 2.0 | 0.3 | 0.45 | 0.6 |
| `second_device` | academic | 5 | 2.0 | 0.45 | 0.6 | 0.75 |
| `headphones` | academic | 10 | 3.0 | 0.2 | 0.3 | 0.4 |
| `voice_activity` | academic | 20 | 1.0 | 0.1 | 0.2 | 0.3 |
| `multiple_speakers` | academic | 10 | 3.0 | 0.3 | 0.4 | 0.5 |
| `tab_hidden` | academic | 10 | 0.0 | 0.25 | 0.35 | 0.45 |
| `window_blur` | academic | 10 | 0.0 | 0.1 | 0.2 | 0.3 |
| `fullscreen_exit` | academic | 5 | 0.0 | 0.2 | 0.3 | 0.4 |
| `screen_share_stop` | academic | 1 | 0.0 | 0.4 | 0.5 | 0.6 |
| `copy_paste` | academic | 1 | 0.0 | 0.2 | 0.3 | 0.4 |
| `proctor_manual` | academic | 1 | 0.0 | 0.6 | 0.6 | 0.6 |
| `screen_track_ended` | technical | 1 | 0.0 | 0.5 | 0.5 | 0.5 |
| `camera_lost` | technical | 5 | 0.0 | 0.8 | 0.8 | 0.8 |
| `mic_lost` | technical | 5 | 0.0 | 0.3 | 0.3 | 0.3 |
| `network_lost` | technical | 30 | 0.0 | 0.4 | 0.4 | 0.4 |
| `scene_quality_low` | technical | 30 | 5.0 | 0.3 | 0.3 | 0.3 |

## Взаимодействия γ (пары независимых сигналов)

| Пара | γ Low | γ Balanced | γ Strict |
|---|---|---|---|
| `book_paper` + `head_away` | — | 0.15 | 0.2 |
| `face_missing` + `tab_hidden` | 0.1 | 0.15 | 0.2 |
| `gaze_away` + `head_away` | — | 0.05 | 0.1 |
| `head_away` + `phone` | 0.15 | 0.2 | 0.25 |
| `head_away` + `voice_activity` | — | 0.1 | 0.15 |
| `multiple_faces` + `voice_activity` | 0.15 | 0.2 | 0.25 |
| `multiple_speakers` + `voice_activity` | 0.15 | 0.2 | 0.25 |
| `phone` + `voice_activity` | 0.1 | 0.15 | 0.2 |
| `second_device` + `tab_hidden` | — | 0.15 | 0.2 |
| `tab_hidden` + `window_blur` | — | 0.05 | 0.1 |

## Формат события клиента (`ClientProctoringEvent`, §13)

```json
{
  "client_event_id": "5f1c…-uuid",
  "seq": 42,
  "event_type": "PHONE_DETECTED",
  "source": "client_ai",
  "detector": "phone_object",
  "model_version": "object_detector-1.0",
  "confidence": 0.91,
  "quality_score": 0.85,
  "severity": null,
  "started_at": "2026-09-09T10:15:30.120Z",
  "ended_at": "2026-09-09T10:15:33.480Z",
  "payload": {"bbox": [0.61, 0.42, 0.18, 0.22], "frames": 14, "fps": 6.5}
}
```

Сервер (`ClientEventIn`) отклоняет неизвестный `event_type` (422), `ended_at < started_at`, `confidence/quality_score` вне 0..1; `severity: null` заменяется значением каталога; `is_technical` выставляется по `category`. Сохранение — `proctoring_events` (минимальные поля §20 + `client_event_id`, `sequence_no`).
