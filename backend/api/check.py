"""
Checks what the screens send, with the messages people see when something is wrong. Each check
also says what TypeScript type it accepts, so the client's types come from here.
"""

from typing import Any, Callable

from bson import ObjectId

from ..core import AppError
from ..rules.js import re


class Invalid(AppError):
    def __init__(self, message: str):
        super().__init__("BAD_REQUEST", message)


GENERIC = "Check the values and try again."


class Check:
    """Parses a value from JSON, or raises Invalid with the first problem found."""

    optional = False
    default: Any = None

    def parse(self, value: Any) -> Any:  # pragma: no cover - overridden
        raise NotImplementedError

    def ts(self) -> str:  # pragma: no cover - overridden
        raise NotImplementedError


class Str(Check):
    def __init__(
        self,
        *,
        trim: bool = False,
        lower: bool = False,
        min: tuple[int, str] | None = None,
        max: tuple[int, str] | None = None,
        pattern: tuple[str, str] | None = None,
        refine: tuple[Callable[[str], bool], str] | None = None,
        convert: Callable[[str], Any] | None = None,
    ):
        self.trim, self.lower, self.min, self.max = trim, lower, min, max
        self.pattern = (re.compile(pattern[0]), pattern[1]) if pattern else None
        self.refine, self.convert = refine, convert

    def parse(self, value: Any) -> Any:
        if not isinstance(value, str):
            raise Invalid(GENERIC)
        if self.trim:
            value = value.strip()
        if self.lower:
            value = value.lower()
        if self.max and len(value) > self.max[0]:
            raise Invalid(self.max[1])
        if self.min and len(value) < self.min[0]:
            raise Invalid(self.min[1])
        if self.pattern and not self.pattern[0].search(value):
            raise Invalid(self.pattern[1])
        if self.refine and not self.refine[0](value):
            raise Invalid(self.refine[1])
        return self.convert(value) if self.convert else value

    def ts(self) -> str:
        return "string"


class Num(Check):
    def __init__(self, label: str | None = None, *, whole: str | None = None, minimum: tuple[float, str] | None = None, maximum: tuple[float, str] | None = None):
        self.label, self.whole, self.minimum, self.maximum = label, whole, minimum, maximum

    def parse(self, value: Any) -> Any:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise Invalid(f"{self.label} must be a number." if self.label else GENERIC)
        if self.whole and not float(value).is_integer():
            raise Invalid(self.whole)
        if self.minimum and value < self.minimum[0]:
            raise Invalid(self.minimum[1])
        if self.maximum and value > self.maximum[0]:
            raise Invalid(self.maximum[1])
        return int(value) if float(value).is_integer() else value

    def ts(self) -> str:
        return "number"


class Bool(Check):
    def parse(self, value: Any) -> Any:
        if not isinstance(value, bool):
            raise Invalid(GENERIC)
        return value

    def ts(self) -> str:
        return "boolean"


class OneOf(Check):
    def __init__(self, *values: str):
        self.values = values

    def parse(self, value: Any) -> Any:
        if value not in self.values:
            raise Invalid(GENERIC)
        return value

    def ts(self) -> str:
        return " | ".join(f'"{v}"' for v in self.values)


class List(Check):
    def __init__(self, item: Check, max: tuple[int, str] | None = None):
        self.item, self.max = item, max

    def parse(self, value: Any) -> Any:
        if not isinstance(value, list):
            raise Invalid(GENERIC)
        if self.max and len(value) > self.max[0]:
            raise Invalid(self.max[1])
        return [self.item.parse(v) for v in value]

    def ts(self) -> str:
        inner = self.item.ts()
        return f"({inner})[]" if "|" in inner else f"{inner}[]"


class Nullable(Check):
    def __init__(self, inner: Check):
        self.inner = inner

    def parse(self, value: Any) -> Any:
        return None if value is None else self.inner.parse(value)

    def ts(self) -> str:
        return f"{self.inner.ts()} | null"


class Optional(Check):
    """May be left out; then `default` is used."""

    optional = True

    def __init__(self, inner: Check, default: Any = None):
        self.inner, self.default = inner, default

    def parse(self, value: Any) -> Any:
        return self.inner.parse(value)

    def ts(self) -> str:
        return self.inner.ts()


class Obj(Check):
    """An object with these fields, in this order. Unknown fields are dropped."""

    def __init__(self, **fields: Check):
        self.fields = fields

    def extend(self, **fields: Check) -> "Obj":
        return Obj(**self.fields, **fields)

    def parse(self, value: Any) -> Any:
        if not isinstance(value, dict):
            raise Invalid(GENERIC)
        out = {}
        for name, check in self.fields.items():
            if name in value:
                out[name] = check.parse(value[name])
            elif check.optional:
                out[name] = check.default() if callable(check.default) else check.default
            else:
                raise Invalid(GENERIC)
        return out

    def ts(self) -> str:
        parts = [f"{name}{'?' if check.optional else ''}: {check.ts()}" for name, check in self.fields.items()]
        return "{ " + "; ".join(parts) + " }"


class Nothing(Check):
    """A procedure that takes no input."""

    def parse(self, value: Any) -> Any:
        return None

    def ts(self) -> str:
        return "void"


# ------------------------------------------------------------ the fields


def text(label: str, max: int, min_message: str | None = None) -> Str:
    return Str(trim=True, max=(max, f"{label} is too long ({max} characters at most)."), min=(1, min_message) if min_message else None)


ID = Str(pattern=(r"^[a-f0-9]{24}$", "That link isn't valid."), convert=ObjectId)


def quantity(label: str, whole: str | None = None) -> Num:
    return Num(label, whole=whole, minimum=(0, f"{label} can't be negative."), maximum=(10_000_000, f"{label} is too large."))


_EMAIL = re.compile(r"^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$")
EMAIL = Str(trim=True, lower=True, max=(200, "Enter a valid email address."), refine=(lambda v: bool(_EMAIL.match(v)), "Enter a valid email address."))
OCR_TEXT = Str(max=(100_000, "That text is too long."))
SUPPLIER_KEY = Str(pattern=(r"^[a-z0-9]{1,80}$", "That supplier link isn't valid."))
SPOT = Obj(**{k: Num(minimum=(0, GENERIC), maximum=(1, GENERIC)) for k in ("x", "y", "w", "h")})
