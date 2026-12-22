"""Серверная проверка атаки предъявления (PAD) для HYBRID_IDENTITY (ADR-013 §5, §7.3).

PAD решает, предъявлено ли живое лицо, а не фото, экран или маска. Модель PAD выбирается по
лицензии и испытаниям T04 (карточка HYB-07); до этого решения модели нет и ``get_pad_engine``
возвращает None. Без PAD сервер не допускает попытку автоматически: итог ``UNAVAILABLE``, и
личность подтверждает сотрудник. Наличие PAD не считается полной защитой: подмена источника
кадра (виртуальная камера, внедрение медиа) — отдельный остаточный риск.

Кандидат для испытаний — ``app.face_pad_minifasnet`` (выбран по лицензии, docs/ai/t04-protocol.md).
Он сюда не подключён намеренно: включать PAD можно только после подписанного отчёта T04, иначе
ошибки модели молча решали бы, кого допустить.

Подключение модели: реализация ``PadEngine`` (версия + ``assess``), которая возвращается из
``get_pad_engine``; модель лежит рядом с кодом, контрольная сумма сверяется при загрузке, сеть
наружу не нужна (как у ``app.face_engine``).
"""

from dataclasses import dataclass
from typing import Protocol

from app.face_engine import in_face_pool

LIVE = "LIVE"
ATTACK = "ATTACK"
UNCERTAIN = "UNCERTAIN"


@dataclass(frozen=True)
class PadResult:
    decision: str


class PadEngine(Protocol):
    version: str

    def assess(self, image: bytes) -> PadResult:
        """LIVE, ATTACK или UNCERTAIN для одного кадра. Вызывается в потоке пула."""


def get_pad_engine() -> PadEngine | None:
    """Утверждённой модели PAD пока нет (HYB-07)."""
    return None


async def assess_presentation(engine: PadEngine, image: bytes) -> PadResult:
    return await in_face_pool(engine.assess, image)
