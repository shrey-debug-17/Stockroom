"""
Writes the client's API types from the Python definitions: `python -m backend.api.typescript`.
The screens then get a type error wherever they use the API differently from how Python answers.
"""

import sys
import types
from pathlib import Path
from typing import Any, Literal, NotRequired, Union, get_args, get_origin, get_type_hints, is_typeddict

from . import contract
from .procedures import PROCEDURES

OUT = Path(__file__).resolve().parents[2] / "client" / "src" / "api-contract.ts"
HEADER = """// Generated from backend/api/contract.py and backend/api/procedures.py by
// `python -m backend.api.typescript`. Don't edit it here: change the Python and run that again.
/* eslint-disable */
"""


def _ts(t: Any, named: dict[str, Any]) -> str:
    if t is None or t is type(None):
        return "null"
    if t is str:
        return "string"
    if t in (int, float):
        return "number"
    if t is bool:
        return "boolean"
    if is_typeddict(t):
        named[t.__name__] = t
        return t.__name__
    origin = get_origin(t)
    if origin is Literal:
        return " | ".join(f'"{v}"' if isinstance(v, str) else str(v).lower() for v in get_args(t))
    if origin in (Union, types.UnionType):
        return " | ".join(_ts(a, named) for a in get_args(t))
    if origin is list:
        inner = _ts(get_args(t)[0], named)
        return f"({inner})[]" if "|" in inner else f"{inner}[]"
    if origin is dict:
        return f"Record<string, {_ts(get_args(t)[1], named)}>"
    if origin is NotRequired:
        return _ts(get_args(t)[0], named)
    raise TypeError(f"No TypeScript for {t!r}")


def _interface(t: Any, named: dict[str, Any]) -> str:
    hints = get_type_hints(t, include_extras=True)
    lines = []
    for key, hint in hints.items():
        optional = get_origin(hint) is NotRequired or key in getattr(t, "__optional_keys__", set())
        name = key if key.isidentifier() else f'"{key}"'
        lines.append(f"  {name}{'?' if optional else ''}: {_ts(hint, named)};")
    return f"export interface {t.__name__} {{\n" + "\n".join(lines) + "\n}\n"


def render() -> str:
    named: dict[str, Any] = {}
    entries = []
    for name, p in sorted(PROCEDURES.items()):
        output = "null" if p.output is None else _ts(p.output, named)
        entries.append(f'  "{name}": {{ kind: "{p.kind}"; input: {p.input.ts()}; output: {output} }};')
    for t in vars(contract).values():
        if is_typeddict(t):
            named.setdefault(t.__name__, t)
    done: set[str] = set()
    blocks = []
    while len(done) < len(named):
        for key in sorted(set(named) - done):
            blocks.append(_interface(named[key], named))
            done.add(key)
    return HEADER + "\n" + "\n".join(blocks) + "\nexport interface Procedures {\n" + "\n".join(entries) + "\n}\n"


if __name__ == "__main__":
    text = render()
    if "--check" in sys.argv:
        if not OUT.exists() or OUT.read_text() != text:
            sys.exit("client/src/api-contract.ts is out of date. Run: python -m backend.api.typescript")
    else:
        OUT.write_text(text)
        print(f"Wrote {OUT}")

