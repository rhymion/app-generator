"""scripts/add_audit_log_migration.py (Issue #1551): adds the append-only SQL to a consumer's migrations once per version."""
import hashlib
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'scripts'))

import add_audit_log_migration as tool  # noqa: E402

NOW = datetime(2026, 12, 21, 1, 2, 3, tzinfo=timezone.utc)
INIT = 'CREATE TABLE "user" (\n);\nCREATE TABLE "audit_log" (\n);\nCREATE TABLE "audit_log_digest" (\n);\n'
OLD_COPY = 'CREATE OR REPLACE FUNCTION audit_log_reject_change() RETURNS trigger\nLANGUAGE plpgsql AS $$ $$;\n'

# Statements of the SQL file without comments, per version. A changed statement needs a new version, or a consumer whose
# migrations hold the previous text never gets the new one.
CURRENT = (2, '40ada6d63d6e7849a89bce8ed8b2a2f7969689af451e7f24423bad2202d2e643')


def _migrations(tmp_path: Path, **files: str) -> Path:
    root = tmp_path / 'migrations'
    root.mkdir()
    for name, sql in files.items():
        (root / name.lstrip('m')).mkdir()
        (root / name.lstrip('m') / 'migration.sql').write_text(sql)
    return root


def _names(root: Path) -> list[str]:
    return sorted(d.name for d in root.iterdir())


def test_version_is_raised_when_a_statement_changes() -> None:
    text = tool.SQL_FILE.read_text(encoding='utf-8')
    code = '\n'.join(line.strip() for line in text.splitlines() if line.strip() and not line.strip().startswith('--'))
    digest = hashlib.sha256(code.encode()).hexdigest()
    assert (tool.sql_version(text), digest) == CURRENT, (
        'prisma/sql/audit_log_append_only.sql changed: raise its version line and update CURRENT here')


def test_writes_one_migration_and_a_second_run_does_nothing(tmp_path: Path) -> None:
    root = _migrations(tmp_path, m20260101000000_init=INIT)
    written, _ = tool.add_migration(root, tool.SQL_FILE, NOW)
    assert written == root / '20261221010203_audit_log_append_only' / 'migration.sql'
    assert written.read_text() == tool.SQL_FILE.read_text()
    again, message = tool.add_migration(root, tool.SQL_FILE, NOW)
    assert again is None and 'nothing to do' in message
    assert len(_names(root)) == 2


def test_outdated_copy_gets_a_new_migration_and_stays_untouched(tmp_path: Path) -> None:
    root = _migrations(tmp_path, m20260101000000_init=INIT, m20260202000000_append_only=OLD_COPY)
    written, message = tool.add_migration(root, tool.SQL_FILE, NOW)
    assert written is not None and 'older version 1' in message
    assert (root / '20260202000000_append_only' / 'migration.sql').read_text() == OLD_COPY
    assert tool.add_migration(root, tool.SQL_FILE, NOW)[0] is None


def test_is_dated_after_a_migration_from_the_future(tmp_path: Path) -> None:
    root = _migrations(tmp_path, m20270101000000_init=INIT)
    written, _ = tool.add_migration(root, tool.SQL_FILE, NOW)
    assert written is not None and _names(root) == ['20270101000000_init', written.parent.name]


def test_refuses_a_name_it_cannot_sort_after(tmp_path: Path) -> None:
    root = _migrations(tmp_path, m20260101000000_init=INIT, mz_last='SELECT 1;')
    with pytest.raises(ValueError, match='z_last'):
        tool.add_migration(root, tool.SQL_FILE, NOW)
    assert _names(root) == ['20260101000000_init', 'z_last']


@pytest.mark.parametrize('table', tool.REQUIRED_TABLES)
def test_does_nothing_until_the_tables_exist(tmp_path: Path, table: str) -> None:
    root = _migrations(tmp_path, m20260101000000_init=INIT.replace(f'"{table}"', '"other"'))
    written, message = tool.add_migration(root, tool.SQL_FILE, NOW)
    assert written is None and message.endswith(f'creates {table}')


def test_does_nothing_without_a_migrations_directory(tmp_path: Path) -> None:
    assert tool.main(['--migrations-dir', str(tmp_path / 'none')]) == 0
    assert not (tmp_path / 'none').exists()
