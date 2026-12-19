"""DB time windows. Never assign a zero for a missing observation."""

from datetime import datetime, timedelta

from sqlalchemy import select

from app.studies.models import Participation
from app.timeutils import utc_now


def practice_until(data):
    return datetime.fromisoformat(data["locked"]) + timedelta(
        days=data.get("practice_window_days", 7)
    )


def repeat_until(data):
    """End of the window for the day-30 work: the due date plus the protocol's window."""
    return datetime.fromisoformat(data["due"]) + timedelta(days=data.get("window_days", 7))


def advance(row, now):
    d = row.data
    if row.state in ("TEST", "DIALOGUE", "PRACTICE", "REPEAT") and now >= datetime.fromisoformat(
        d["deadline"]
    ):
        reason = "TIMEOUT_" + row.state
        if row.state in ("TEST", "DIALOGUE"):
            # K exists only for a finished test: part of the set is not the approved set.
            finished = row.state == "DIALOGUE"
            correct = d.get("correct") if finished else None
            valid = d.get("valid") if finished else None
            prediction = dict(
                decision=None,
                missing=reason,
                D=None,
                K=100 * correct / valid if correct is not None and valid else None,
                correct=correct,
                valid=valid,
            )
            row.data = {**d, "prediction": prediction, "locked": now.isoformat()}
            row.state = "PREDICTED"
        else:
            row.data = {**d, "absence": reason}
            row.state = "MISSING"
    elif row.state == "PREDICTED" and now >= practice_until(d):
        row.state = "MISSING"
        row.data = {**d, "absence": "PRACTICE_NOT_STARTED"}
    elif row.state in ("FEEDBACK", "FOLLOWUP", "REPEAT"):
        due = datetime.fromisoformat(d["due"])
        if now >= repeat_until(d):
            row.state = "MISSING"
            row.data = {**d, "absence": "WINDOW_CLOSED"}
        elif row.state == "FEEDBACK" and now >= due:
            row.state = "FOLLOWUP"
            row.data = {**d, "reminder": now.isoformat()}
        else:
            return False
    else:
        return False
    row.version += 1
    return True


async def scheduled(db):
    rows = await db.scalars(
        select(Participation)
        .where(
            Participation.state.in_(
                ["TEST", "DIALOGUE", "PREDICTED", "PRACTICE", "FEEDBACK", "FOLLOWUP", "REPEAT"]
            )
        )
        .with_for_update(skip_locked=True)
    )
    now = utc_now()
    count = sum(advance(row, now) for row in rows)
    await db.commit()
    return count
