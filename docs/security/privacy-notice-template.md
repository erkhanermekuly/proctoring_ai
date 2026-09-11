# Шаблон уведомления о политике обработки данных (privacy notice) — ru / kk / en

Требования: ТЗ §7 (отображение политики и согласия/уведомления перед экзаменом), §3 (скрытая запись исключена), §12 (биометрия), §16 (evidence), §22 (privacy by design), §27 (нейтральные формулировки, три языка). Версия уведомления задаётся в политике прокторинга (`proctoring_policies.privacy.notice_version`, по умолчанию `2026-09`) и фиксируется при согласии в `consent_records.notice_version` и `exam_sessions.consent_version`. Плейсхолдеры `{{…}}` заполняются организацией; юридическая проверка текста — на стороне заказчика.

Scopes согласия (`consent_records.scopes`): `camera`, `mic`, `screen`, `biometric`. Уведомление показывается на языке пользователя (`users.locale`), текст переопределяется через `localization_strings` (ключи `privacy.notice.*`).

---

## Русский (ru)

**Уведомление об обработке данных во время дистанционного экзамена**
Версия: {{notice_version}} · Организация: {{organization_name}} · Экзамен: {{exam_title}}

Перед началом экзамена, пожалуйста, ознакомьтесь с тем, какие данные обрабатываются и зачем.

**1. Кто обрабатывает данные.** Оператор — {{organization_name}} ({{organization_contact}}). Платформа развёрнута {{deployment_note: в инфраструктуре организации / у поставщика}}; данные не передаются третьим лицам, кроме случаев, предусмотренных законом и договором.

**2. Какие данные и для чего.**
- *Учётные данные* (ФИО, e-mail, идентификатор студента) — для допуска к экзамену и учёта результата.
- *Ответы на вопросы и результаты* — для оценивания; сохраняются по мере ввода, версии ответов фиксируются с серверным временем.
- *Видео с камеры, звук с микрофона и изображение экрана* — анализируются **на вашем устройстве** для выявления событий (отсутствие лица, посторонние лица, посторонние предметы, речь, переключение окон). На сервер передаются описания событий (тип, время, уверенность), а не непрерывная запись.
- *Короткие фрагменты записи (около {{pre_seconds}} секунд до и {{post_seconds}} секунд после события)* — сохраняются только при возникновении события как подтверждающие материалы для проверки человеком.
- *Проверка личности* {{if identity}}: сравнение изображения с камеры с эталонной фотографией и проверка «живого» присутствия. Результат содержит оценку сходства и качество изображения. Биометрический шаблон {{store_biometric_template: не сохраняется / сохраняется в течение … по основанию …}}.
- *Технические сведения* (браузер, устройство, качество сети и камеры, IP-адрес) — для обеспечения работоспособности и разбора технических сбоев. Потеря сети или камеры **не считается нарушением**.
- *Живой просмотр* {{if live_video_allowed}}: в этом экзамене проктор может видеть изображение с вашей камеры {{if screen_monitoring}} и экрана {{endif}} в режиме реального времени; запись живого просмотра не ведётся.

**3. Как принимаются решения.** Автоматические сигналы системы не являются доказательством нарушения. Каждое событие проверяет проктор, преподаватель или экзаменационная комиссия; вы вправе подать апелляцию {{if appeals_enabled}} в течение {{appeal_window_hours}} часов после публикации результата {{endif}}.

**4. Кто имеет доступ.** Результаты — преподаватель и уполномоченные сотрудники; фрагменты записи и события — прокторы, преподаватель, комиссия; биометрические данные — только сотрудники с отдельным правом доступа. Каждый просмотр записи фиксируется в журнале.

**5. Сроки хранения.** Фрагменты записи — {{evidence_retention_days}} дней (дольше — при подтверждённом нарушении или апелляции); снимки проверки личности — {{identity_capture_retention_days}} дней; события — {{events_retention_days}} дней; журнал доступа — {{audit_retention_days}} дней. Ответы и результаты хранятся согласно правилам организации.

**6. Ваши права.** Вы можете запросить сведения о своих данных, их исправление или удаление по истечении срока хранения, обратившись: {{dpo_contact}}. Отказ от проверки личности или трансляции экрана возможен только в порядке, установленном организацией (специальные условия).

**7. Что вы видите во время экзамена.** Индикаторы состояния камеры, микрофона, демонстрации экрана и сети всегда отображаются на экране. Скрытая запись не ведётся.

☐ Я ознакомлен(а) с уведомлением и даю согласие на обработку данных в описанном объёме для проведения экзамена.
☐ {{if biometric}} Я даю согласие на обработку биометрических данных для проверки личности.

---

## Қазақша (kk)

**Қашықтықтан емтихан кезінде деректерді өңдеу туралы хабарлама**
Нұсқасы: {{notice_version}} · Ұйым: {{organization_name}} · Емтихан: {{exam_title}}

Емтиханды бастамас бұрын қандай деректер және не үшін өңделетінімен танысыңыз.

**1. Деректерді кім өңдейді.** Оператор — {{organization_name}} ({{organization_contact}}). Платформа {{deployment_note: ұйымның инфрақұрылымында / жеткізушіде}} орналастырылған; деректер заңда және шартта көзделген жағдайлардан басқа үшінші тұлғаларға берілмейді.

**2. Қандай деректер және не үшін.**
- *Есептік деректер* (аты-жөні, e-mail, студент идентификаторы) — емтиханға жіберу және нәтижені есепке алу үшін.
- *Сұрақтарға жауаптар мен нәтижелер* — бағалау үшін; енгізілген сайын сақталады, жауап нұсқалары сервер уақытымен тіркеледі.
- *Камера бейнесі, микрофон дыбысы және экран кескіні* — оқиғаларды анықтау үшін (беттің болмауы, бөгде адамдар, бөгде заттар, сөйлеу, терезелерді ауыстыру) **сіздің құрылғыңызда** талданады. Серверге үздіксіз жазба емес, оқиғалардың сипаттамасы (түрі, уақыты, сенімділігі) жіберіледі.
- *Қысқа жазба үзінділері (оқиғаға дейін шамамен {{pre_seconds}} секунд және кейін {{post_seconds}} секунд)* — тек оқиға болған кезде адам тексеруі үшін растайтын материал ретінде сақталады.
- *Жеке басты тексеру* {{if identity}}: камерадағы кескінді эталондық фотомен салыстыру және «тірі» қатысуды тексеру. Нәтижеде ұқсастық бағасы мен кескін сапасы болады. Биометриялық үлгі {{store_biometric_template: сақталмайды / … мерзімге … негізде сақталады}}.
- *Техникалық мәліметтер* (браузер, құрылғы, желі мен камера сапасы, IP-мекенжай) — жұмысқа қабілеттілікті қамтамасыз ету және техникалық ақауларды талдау үшін. Желінің немесе камераның жоғалуы **бұзушылық болып саналмайды**.
- *Тікелей бақылау* {{if live_video_allowed}}: бұл емтиханда проктор камераңыздың {{if screen_monitoring}} және экраныңыздың {{endif}} кескінін нақты уақытта көре алады; тікелей бақылау жазылмайды.

**3. Шешімдер қалай қабылданады.** Жүйенің автоматты сигналдары бұзушылықтың дәлелі емес. Әрбір оқиғаны проктор, оқытушы немесе емтихан комиссиясы тексереді; сіз {{if appeals_enabled}} нәтиже жарияланғаннан кейін {{appeal_window_hours}} сағат ішінде {{endif}} апелляция бере аласыз.

**4. Кімнің қолжетімділігі бар.** Нәтижелер — оқытушы мен уәкілетті қызметкерлер; жазба үзінділері мен оқиғалар — прокторлар, оқытушы, комиссия; биометриялық деректер — тек жеке қолжетімділік құқығы бар қызметкерлер. Жазбаны әрбір қарау журналда тіркеледі.

**5. Сақтау мерзімдері.** Жазба үзінділері — {{evidence_retention_days}} күн (расталған бұзушылық немесе апелляция кезінде ұзағырақ); жеке басты тексеру суреттері — {{identity_capture_retention_days}} күн; оқиғалар — {{events_retention_days}} күн; қолжетімділік журналы — {{audit_retention_days}} күн. Жауаптар мен нәтижелер ұйым ережелеріне сәйкес сақталады.

**6. Сіздің құқықтарыңыз.** Өз деректеріңіз туралы мәлімет, оларды түзету немесе сақтау мерзімі өткеннен кейін жою туралы сұрау салу үшін хабарласыңыз: {{dpo_contact}}. Жеке басты тексеруден немесе экранды көрсетуден бас тарту ұйым белгілеген тәртіппен ғана (арнайы жағдайлар) мүмкін.

**7. Емтихан кезінде не көресіз.** Камера, микрофон, экранды көрсету және желі күйінің индикаторлары әрқашан экранда көрсетіледі. Жасырын жазба жүргізілмейді.

☐ Хабарламамен таныстым және емтихан өткізу үшін деректерді сипатталған көлемде өңдеуге келісім беремін.
☐ {{if biometric}} Жеке басты тексеру үшін биометриялық деректерді өңдеуге келісім беремін.

---

## English (en)

**Notice on data processing during a remote exam**
Version: {{notice_version}} · Organization: {{organization_name}} · Exam: {{exam_title}}

Before you start, please read what data is processed and why.

**1. Who processes the data.** The controller is {{organization_name}} ({{organization_contact}}). The platform is deployed {{deployment_note: on the organization's infrastructure / at a provider}}; data is not shared with third parties except as required by law or contract.

**2. What data and for what purpose.**
- *Account data* (name, e-mail, student ID) — to admit you to the exam and record the result.
- *Answers and results* — for grading; answers are saved as you type, and each answer version is recorded with server time.
- *Camera video, microphone audio and screen image* — analysed **on your device** to detect events (face missing, additional people, prohibited objects, speech, window switching). Only event descriptions (type, time, confidence) are sent to the server, not a continuous recording.
- *Short recording clips (about {{pre_seconds}} seconds before and {{post_seconds}} seconds after an event)* — stored only when an event occurs, as supporting material for human review.
- *Identity verification* {{if identity}}: comparison of the camera image with a reference photo and a liveness check. The result contains a similarity score and image quality. A biometric template {{store_biometric_template: is not stored / is stored for … on the basis of …}}.
- *Technical information* (browser, device, network and camera quality, IP address) — to keep the service working and investigate technical issues. Loss of network or camera **is not treated as a violation**.
- *Live monitoring* {{if live_video_allowed}}: in this exam a proctor may see your camera {{if screen_monitoring}} and screen {{endif}} in real time; live monitoring is not recorded.

**3. How decisions are made.** Automatic signals are not evidence of misconduct. Every event is reviewed by a proctor, teacher or exam committee; you may appeal {{if appeals_enabled}} within {{appeal_window_hours}} hours after the result is published {{endif}}.

**4. Who has access.** Results — the teacher and authorised staff; clips and events — proctors, the teacher and the committee; biometric data — only staff with a separate access right. Every viewing of a clip is logged.

**5. Retention.** Clips — {{evidence_retention_days}} days (longer for confirmed incidents or appeals); identity check captures — {{identity_capture_retention_days}} days; events — {{events_retention_days}} days; access log — {{audit_retention_days}} days. Answers and results are kept according to the organization's rules.

**6. Your rights.** You may request information about your data, its correction, or deletion after the retention period by contacting {{dpo_contact}}. Opting out of identity verification or screen sharing is possible only under the organization's accommodation procedure.

**7. What you see during the exam.** Camera, microphone, screen sharing and network status indicators are always shown on screen. There is no hidden recording.

☐ I have read this notice and consent to the processing of my data as described for the purpose of this exam.
☐ {{if biometric}} I consent to the processing of biometric data for identity verification.

---

## Соответствие полям системы

| Плейсхолдер | Источник |
|---|---|
| `notice_version` | `proctoring_policies.privacy.notice_version` → `exam_sessions.consent_version` |
| `pre_seconds`, `post_seconds` | `policy.evidence.pre_seconds/post_seconds` (по умолчанию 8/8) |
| `identity`, `store_biometric_template` | `policy.identity.face_verification`, `policy.identity.store_biometric_template` |
| `live_video_allowed`, `screen_monitoring` | `policy.privacy.live_video_allowed/screen_monitoring` (только Manual/Hybrid) |
| `appeals_enabled`, `appeal_window_hours` | `exams.appeals_enabled`, `exams.appeal_window_hours` (72) |
| `*_retention_days` | `retention_rules` (evidence 90, identity_capture 30, events 365, audit 730) |
| `organization_name/contact`, `dpo_contact` | `organizations.name`, `organizations.settings.privacy_contact` |
| Факт согласия | `consent_records {user_id, session_id, notice_version, scopes, accepted, ip, user_agent}` |
