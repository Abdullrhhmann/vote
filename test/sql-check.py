"""Validate every SQL statement in api/_db.js against the real PostgreSQL
grammar (pglast wraps the actual PG parser).

The neon() tagged-template calls interpolate ${...} as bind parameters, so
each placeholder is replaced with $1, $2, ... before parsing.

  python test/sql-check.py
"""
import re
import sys
import pathlib

import pglast

ROOT = pathlib.Path(__file__).resolve().parent.parent
DB = ROOT / "api" / "_db.js"

src = DB.read_text(encoding="utf-8")

# Pull out every sql`...` / q`...` tagged template.
pattern = re.compile(r"(?:sql\(\)|q)\s*`([^`]*)`", re.S)
statements = pattern.findall(src)

if not statements:
    print("no SQL statements found — the extraction regex needs updating")
    sys.exit(1)

ok = 0
bad = 0
for raw in statements:
    # ${expr} -> positional bind params
    n = 0

    def sub(_m):
        global n
        n += 1
        return f"${n}"

    stmt = re.sub(r"\$\{[^}]*\}", sub, raw).strip()
    if not stmt:
        continue
    label = " ".join(stmt.split())[:72]
    try:
        pglast.parse_sql(stmt)
        print(f"  \033[32mOK\033[0m   {label}")
        ok += 1
    except Exception as e:  # noqa: BLE001
        print(f"  \033[31mFAIL\033[0m {label}\n        {e}")
        bad += 1

print(f"\n{ok} statements parsed, {bad} failed")
sys.exit(1 if bad else 0)
