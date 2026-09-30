# Модели сверки лица (сервер)

Используются `app/face_engine.py` для эталона лица студента и сравнения снимка перед экзаменом.
Файлы получены из [OpenCV Zoo](https://github.com/opencv/opencv_zoo) и хранятся в репозитории:
образ API не скачивает ничего при запуске (on-premise). При загрузке сверяется SHA-256; при
несовпадении движок недоступен (эталон не снимается — 503, сверка перед экзаменом переходит
к ручной проверке).

| Файл | Назначение | Лицензия | SHA-256 |
|---|---|---|---|
| `face_detection_yunet_2023mar.onnx` | детектор лиц YuNet (2023mar) | MIT | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `face_recognition_sface_2021dec.onnx` | шаблон лица SFace (128 чисел), fp32 | Apache-2.0 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |

Источники:

- `models/face_detection_yunet/face_detection_yunet_2023mar.onnx`
- `models/face_recognition_sface/face_recognition_sface_2021dec.onnx`

`model_version` в эталоне и в `identity_checks.details_json.face_match`:
`opencv-yunet-2023mar+sface-2021dec`. После смены модели старые эталоны несовместимы:
сверка с ними переходит к ручной проверке, пока администратор не сбросит эталон.
