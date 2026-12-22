"""What every service shares: who is acting, how they're recorded, and the errors people see."""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from bson import ObjectId

HTTP_STATUS = {
    "BAD_REQUEST": 400,
    "UNAUTHORIZED": 401,
    "FORBIDDEN": 403,
    "NOT_FOUND": 404,
    "CONFLICT": 409,
    "PAYLOAD_TOO_LARGE": 413,
    "TOO_MANY_REQUESTS": 429,
    "INTERNAL_SERVER_ERROR": 500,
    "SERVICE_UNAVAILABLE": 503,
}


class AppError(Exception):
    """An error whose message is written for the person using the app."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message

    @property
    def status(self) -> int:
        return HTTP_STATUS.get(self.code, 500)


def not_found(message: str) -> AppError:
    return AppError("NOT_FOUND", message)


def conflict(message: str) -> AppError:
    return AppError("CONFLICT", message)


def invalid(message: str) -> AppError:
    return AppError("BAD_REQUEST", message)


@dataclass(frozen=True)
class Actor:
    """The signed-in person. Every service call takes one, and every query filters on its teamId."""

    user_id: ObjectId
    team_id: ObjectId
    name: str
    role: str  # "owner" | "member"


def now() -> datetime:
    """Now, to the millisecond, as MongoDB keeps it."""
    t = datetime.now(timezone.utc)
    return t.replace(microsecond=t.microsecond // 1000 * 1000)


INDIA = timezone(timedelta(hours=5, minutes=30))


def indian_day(moment: datetime) -> str:
    """The calendar day in India at a moment, as 2026-12-14. Servers run on UTC, where the day changes at 5:30 am."""
    return (moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)).astimezone(INDIA).date().isoformat()


def stamp(actor: Actor) -> dict:
    """Who did something. The name is copied so history stays readable later."""
    return {"userId": actor.user_id, "name": actor.name, "at": now()}


def iso(value: datetime | None) -> str | None:
    """A time as JavaScript's toISOString() writes it: 2026-12-19T09:00:57.229Z."""
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    value = value.astimezone(timezone.utc)
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond // 1000:03d}Z"


def stamp_view(s: dict) -> dict:
    return {"name": s["name"], "at": iso(s["at"])}


def hex_id(value: ObjectId | None) -> str | None:
    return str(value) if value is not None else None


def object_id(value: str) -> ObjectId | None:
    return ObjectId(value) if ObjectId.is_valid(value) and len(value) == 24 else None
