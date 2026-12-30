"""Issue #1590: every table the cross-entity search reads has its trigram and full-text indexes.

The search also reads the child tables of a search entity (`no_page_children`: embedded children, x-bridge
children and flattened one-to-one targets). These tests compare the predicates of the generated search query
with the index expressions of both provisioning files: PostgreSQL uses an expression index only for the same
expression (Issue #725), so a child without a matching index is read in full by every search.
"""
import contextlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from build_user_schema import build_user_schema
from generate import generate, plan_search_indexes

REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURES = REPO_ROOT / 'code_generator' / 'tests' / 'fixtures'
COMPOSE = REPO_ROOT / 'scripts' / 'compose_child_datagrid_e2e_fixture.py'

FLATTEN_MODEL = """
model sx_account_profile {
  id            String     @id @default(cuid())
  sx_account_id String     @unique
  sx_account    sx_account @relation(fields: [sx_account_id], references: [id], onDelete: Cascade)
  biography     String?
  motto         String
}
"""


@pytest.fixture(scope='module')
def out(tmp_path_factory) -> Path:
    """The default schema plus the security fixture: embedded children, x-bridge children of two parents,
    a proxy view of a search entity; and a flattened one-to-one target added here."""
    app = tmp_path_factory.mktemp('search_child_indexes')
    (app / 'code_generator').mkdir()
    (app / 'prisma').mkdir()
    for name in ('json_schema.yaml', 'json_schema_internal.yaml'):
        shutil.copy(REPO_ROOT / 'code_generator' / name, app / 'code_generator')
    shutil.copy(REPO_ROOT / 'prisma' / 'schema.prisma', app / 'prisma')
    shutil.copytree(REPO_ROOT / 'messages', app / 'messages')
    # The fixture's state-machine diagram path is relative to the app root, the working directory of generate-code.
    shutil.copytree(FIXTURES / 'security_matrix_e2e_gate', app / 'code_generator/tests/fixtures/security_matrix_e2e_gate')
    subprocess.run(
        [sys.executable, str(COMPOSE), str(FIXTURES / 'security_matrix_e2e_gate'), str(app)],
        check=True, capture_output=True, text=True,
    )
    _add_flattened_target(app)
    intermediate = app / 'code_generator' / 'generated_json_schema.yaml'
    with contextlib.chdir(app):
        build_user_schema(app / 'code_generator' / 'json_schema.yaml', app / 'prisma' / 'schema.prisma', intermediate)
        generate(str(intermediate), str(app))
    return app


def _add_flattened_target(app: Path) -> None:
    from ruamel.yaml import YAML

    yaml = YAML()
    path = app / 'code_generator' / 'json_schema.yaml'
    schema = yaml.load(path.read_text())
    schema['definitions']['sx_account']['properties']['sx_account_profile'] = {
        'x-outputType': 'flatten', '$ref': '#/definitions/sx_account_profile',
    }
    schema['definitions']['sx_account_profile'] = {'properties': {
        'sx_account_id': {'x-relationship': {}}, 'biography': {}, 'motto': {},
    }}
    with path.open('w') as f:
        yaml.dump(schema, f)
    prisma = app / 'prisma' / 'schema.prisma'
    text = prisma.read_text().replace('model sx_account {\n', 'model sx_account {\n  sx_account_profile sx_account_profile?\n', 1)
    prisma.write_text(text + FLATTEN_MODEL)


def _norm(expr: str) -> str:
    return re.sub(r'\s+', ' ', expr.replace('child.', '').replace('"', '')).strip()


def _searched(out: Path) -> list[tuple[str, set[str], set[str], bool]]:
    """(table, full-text expressions, trigram columns, is_child) of every subquery of the generated search."""
    src = (out / 'lib' / 'search' / 'helpers.ts').read_text()
    subqueries = re.findall(r'subQueries\.push\(Prisma\.sql`(.*?)`\);', src, re.S)
    rows = []
    for sql in subqueries:
        table, child = re.search(r'FROM "(\w+)"( child)?', sql).groups()
        where = sql[sql.index('WHERE\n'):]
        ts = {_norm(e) for e in re.findall(r"to_tsvector\('simple', (.*?)\) @@", where, re.S)}
        trgm = set(re.findall(r"COALESCE\((?:child\.)?(\w+), ''\) (?:%|ILIKE)", where))
        assert ts and trgm, sql
        rows.append((table, ts, trgm, bool(child)))
    return rows


def _indexes(text: str) -> list[tuple[str, str, str]]:
    """(name, table, normalized expression) of every CREATE INDEX statement."""
    found = re.findall(
        r'CREATE INDEX CONCURRENTLY IF NOT EXISTS "(\w+)"\s+ON "(\w+)" USING GIN \((.*)\)(?:;|`)', text)
    return [(name, table, _norm(expr)) for name, table, expr in found]


PROVISIONING = ['scripts/create-gin-indexes.sql', 'lib/db-init.ts']


@pytest.mark.parametrize('path', PROVISIONING)
def test_every_searched_table_has_an_index_for_each_predicate(out, path):
    have = {(table, expr) for _, table, expr in _indexes((out / path).read_text())}
    missing = []
    for table, ts, trgm, _child in _searched(out):
        want = {f"to_tsvector('simple', {e})" for e in ts} | {f"(COALESCE({c}, '')) gin_trgm_ops" for c in trgm}
        missing += [(table, e) for e in want if (table, e) not in have]
    assert missing == []


def test_the_schema_has_every_kind_of_searched_child(out):
    """Guards the test above against passing on a schema without the children it is about."""
    children = [table for table, _, _, child in _searched(out) if child]
    assert 'dashboard_widget' in children      # embedded
    assert children.count('sx_memo') == 2      # x-bridge, two parents
    assert 'sx_account_profile' in children    # flattened


@pytest.mark.parametrize('path', PROVISIONING)
def test_no_index_is_declared_twice_and_a_child_gets_no_bare_column_index(out, path):
    indexes = _indexes((out / path).read_text())
    names = [name for name, _, _ in indexes]
    assert sorted(names) == sorted(set(names))
    keys = [(table, expr) for _, table, expr in indexes]
    assert len(keys) == len(set(keys))
    assert 'idx_sx_memo_body_gin_trgm_v2' in names
    assert 'idx_sx_memo_tsv_gin' in names
    assert 'idx_sx_memo_body_gin_trgm' not in names


def test_both_provisioning_files_declare_the_same_indexes(out):
    sql, ts = ((out / p).read_text() for p in PROVISIONING)
    assert _indexes(sql) == _indexes(ts)


def _entity(model: str, fields: list[str], children: list[dict] = ()) -> dict:
    return {
        'model': model, 'text_fields': fields, 'trgm_index_fields': fields,
        'ts_vector_fields_sql': _ts(fields), 'no_page_children': list(children),
    }


def _child(name: str, fields: list[str]) -> dict:
    return {'child_name': name, 'text_fields': fields, 'index_ts_vector_fields_sql': _ts(fields)}


def _ts(fields: list[str]) -> str:
    return " || ' ' || ".join(f"COALESCE({f}, '')" for f in fields)


def test_a_child_with_its_own_search_shares_the_index_of_the_same_expression():
    entities = [_entity('quiz', ['title'], [_child('step', ['name'])]), _entity('step', ['name'])]
    gin, tsv = plan_search_indexes(entities, {})
    assert [e['model'] for e in gin] == ['quiz', 'step']
    assert [i['name'] for i in tsv] == ['idx_quiz_tsv_gin', 'idx_step_tsv_gin']


def test_a_child_searched_by_other_columns_than_its_own_search_gets_its_own_index_name():
    """`x-search.text_fields` narrows the entity's own search, not the search under its parent. One name for
    both expressions would leave the second index uncreated (IF NOT EXISTS checks the name only)."""
    entities = [_entity('quiz', ['title'], [_child('step', ['name', 'note'])]), _entity('step', ['name'])]
    gin, tsv = plan_search_indexes(entities, {'step': ['extra']})
    step = [i for i in tsv if i['model'] == 'step']
    # the entity's own index keeps the name it has in existing databases
    assert step[0] == {'name': 'idx_step_tsv_gin', 'model': 'step', 'ts_vector_fields_sql': _ts(['name'])}
    assert re.fullmatch(r'idx_step_tsv_[0-9a-f]{8}_gin', step[1]['name'])
    assert step[1]['ts_vector_fields_sql'] == _ts(['name', 'note'])
    assert next(e for e in gin if e['model'] == 'step') == {
        'model': 'step', 'trgm_index_fields': ['name', 'note', 'extra'], 'legacy_trgm_fields': ['name'],
    }
