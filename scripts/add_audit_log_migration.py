#!/usr/bin/env python3
"""Add prisma/sql/audit_log_append_only.sql to a consumer's Prisma migrations (Issue #1551).

Writes one new migration when none of the existing ones holds the current version of the SQL. An existing migration is
never edited, because it may already be applied. Run it, review the file and commit it; every deploy also checks the
database itself (npm run db:post-migrate), so a missed run leaves nothing unprotected.

It is a separate command and not part of generate-code, which also runs in Docker and Vercel builds, where a migration
that is not in the repository would be wrong.

The migrations are read from ../prj/prisma/migrations when a sibling prj/ directory exists (see prj_sync.py), else from
prisma/migrations. Exit code: 0 = written or nothing to do, 1 = error.
See docs/knowledge/audit-log-append-only.md, "Putting the SQL into a migration".
"""
from __future__ import annotations

import argparse
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SQL_FILE = PROJECT_ROOT / "prisma" / "sql" / "audit_log_append_only.sql"
MIGRATION_NAME = "audit_log_append_only"
REQUIRED_TABLES = ("audit_log", "audit_log_digest", "user")

_VERSION_RE = re.compile(r"^-- audit_log_append_only\.sql version: (\d+)\s*$", re.MULTILINE)
# A copy from before the version line existed.
_UNVERSIONED_RE = re.compile(r"CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+audit_log_reject_change\s*\(", re.IGNORECASE)


def sql_version(text: str) -> int:
    """Version of the append-only SQL in `text`; 1 for a copy without a version line, 0 when it holds none."""
    versions = [int(v) for v in _VERSION_RE.findall(text)]
    if versions:
        return max(versions)
    return 1 if _UNVERSIONED_RE.search(text) else 0


def _creates_table(text: str, table: str) -> bool:
    return re.search(
        rf'CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?public"?\.)?"?{table}"?\s*\(', text, re.IGNORECASE,
    ) is not None


def next_migration_dir_name(existing: list[str], now: datetime) -> str:
    """A name that sorts after every existing one: `prisma migrate deploy` applies them in name order."""
    stamp = int(now.strftime("%Y%m%d%H%M%S"))
    stamps = [int(m.group()) for m in (re.match(r"\d{14}(?=_|$)", name) for name in existing) if m]
    if stamps:
        stamp = max(stamp, max(stamps) + 1)
    name = f"{stamp:014d}_{MIGRATION_NAME}"
    later = [e for e in existing if e >= name]
    if later:
        raise ValueError(f"cannot name a migration that sorts after {max(later)}")
    return name


def add_migration(migrations_dir: Path, sql_file: Path, now: datetime) -> tuple[Path | None, str]:
    """Returns the migration written, or None, and a message for the operator."""
    current_sql = sql_file.read_text(encoding="utf-8")
    current = sql_version(current_sql)
    texts = {f.parent.name: f.read_text(encoding="utf-8") for f in sorted(migrations_dir.glob("*/migration.sql"))}

    missing = [t for t in REQUIRED_TABLES if not any(_creates_table(text, t) for text in texts.values())]
    if missing:
        return None, f"nothing to do yet: no migration in {migrations_dir} creates {', '.join(missing)}"
    found = {name: version for name, text in texts.items() if (version := sql_version(text))}
    if found and max(found.values()) >= current:
        return None, f"nothing to do: {max(found, key=lambda n: found[n])} holds version {max(found.values())}"

    # Directories without a migration.sql count for the name as well.
    names = [d.name for d in migrations_dir.iterdir() if d.is_dir()]
    target = migrations_dir / next_migration_dir_name(names, now) / "migration.sql"
    target.parent.mkdir()
    target.write_text(current_sql, encoding="utf-8")
    why = f"{max(found)} holds the older version {max(found.values())} and was left as it is" if found else "no migration held it"
    return target, f"wrote {target} (version {current}; {why})"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--migrations-dir", type=Path, help="default: ../prj/prisma/migrations, else prisma/migrations")
    args = parser.parse_args(argv)
    prj = PROJECT_ROOT.parent / "prj"
    in_prj = args.migrations_dir is None and prj.is_dir()
    migrations_dir = args.migrations_dir or (prj if in_prj else PROJECT_ROOT) / "prisma" / "migrations"
    try:
        written, message = add_migration(migrations_dir, SQL_FILE, datetime.now(timezone.utc))
    except (OSError, ValueError) as err:
        print(f"[audit-log-migration] ERROR: {err}", file=sys.stderr)
        return 1
    print(f"[audit-log-migration] {message}")
    if written:
        print("[audit-log-migration] Review and commit it. audit_log is locked while an existing table is converted, so "
              "deploy in a quiet period when it is large. No row can be changed afterwards.")
        if in_prj:
            print("[audit-log-migration] Then run `npm run prj:sync` to copy it into this project.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
