"""Which rows a view reaches is decided by its model, not by the fields it shows (GHSA-79r9-g59g-76f2).

`x-generate.fields` used to feed the organization scoping, so a view that did not list organization_id was
generated with no organization isolation, and the security matrix, reading the same flag, asked for no test.
"""
from pathlib import Path
from types import SimpleNamespace

import pytest

from build_context import build_context
from build_user_schema import build_user_schema
from generate import generate
from generators_test import helper_context
from helpers.schema_helpers import org_scope_error, resolve_self_only_flags, table_needs_org_scope

_ID = {'type': 'string', 'pattern': '^c[a-z0-9]{24,}$'}


def _schema(required: bool = True, model_extra: dict | None = None, view_extra: dict | None = None) -> dict:
    return {'definitions': {
        'organization': {'type': 'object', 'properties': {'id': _ID, 'name': {'type': 'string'}}},
        '__order': {
            'type': 'object',
            'required': ['id', 'status'] + (['organization_id'] if required else []),
            'properties': {
                'id': _ID,
                'status': {'type': 'string'},
                'organization_id': {**_ID, 'x-relationship': {'type': 'many-to-one', 'target': 'organization'}},
            },
            **(model_extra or {}),
        },
        'order': {'allOf': [{'$ref': '#/definitions/__order'}]},
        'order_status': {'allOf': [{'$ref': '#/definitions/order'}], **(view_extra or {})},
    }}


def _view_context(schema: dict, fields: list[str] | None) -> dict:
    cfg = {'list': False, 'view': False, 'new': False, 'edit': True, 'delete': False, 'api': True}
    if fields:
        cfg['fields'] = fields
    return build_context({'parent': 'order_status', 'model': 'order', 'definition_key': 'order_status',
                          'generate_config': cfg, 'children': []}, schema)


@pytest.mark.parametrize('fields', [None, ['status'], ['status', 'organization_id']])
@pytest.mark.parametrize('required', [True, False])
def test_organization_scope_does_not_depend_on_the_fields_of_the_view(fields, required):
    ctx = _view_context(_schema(required), fields)
    assert ctx['should_filter_by_org'] is True
    assert ctx['org_relationship_optional'] is (not required)


def test_the_scope_column_is_not_added_to_the_view():
    ctx = _view_context(_schema(), ['status'])
    assert ctx['org_id_client_writable'] is False
    assert 'organizationId' not in ctx['parent_params']


def test_a_self_only_model_is_self_only_in_every_view():
    ctx = _view_context(_schema(model_extra={'x-self-only': True}), ['status'])
    assert ctx['is_self_only'] is True
    assert ctx['self_only_admin_bypass'] is False


def test_a_view_cannot_loosen_its_model_self_only():
    bypass = {'x-self-only': {'admin_bypass': True}}
    strict = {'x-self-only': True}
    assert resolve_self_only_flags(bypass, strict) == (True, False)
    assert resolve_self_only_flags(strict, bypass) == (True, False)
    assert resolve_self_only_flags(bypass, bypass) == (True, True)
    assert resolve_self_only_flags({}, bypass) == (True, True)
    assert resolve_self_only_flags(bypass, {}) == (True, True)
    assert resolve_self_only_flags({}, {}) == (False, False)


_TABLES = {
    'order': SimpleNamespace(fields={'id': None, 'organization_id': None}),
    'tag': SimpleNamespace(fields={'id': None}),
    'user': SimpleNamespace(fields={'id': None, 'organization_id': None}),
}


def test_the_table_alone_decides_whether_scope_is_needed():
    assert [table_needs_org_scope(m, _TABLES) for m in ('order', 'tag', 'user', 'missing')] == [True, False, False, False]


def test_an_unscoped_entity_over_an_organization_table_is_an_error():
    error = org_scope_error('order_status', 'order', {}, False, _TABLES)
    assert error and "'order_status'" in error and 'organization_id' in error
    assert org_scope_error('order_status', 'order', {}, True, _TABLES) is None
    assert org_scope_error('tag', 'tag', {}, False, _TABLES) is None


def test_an_exemption_needs_a_reason_and_something_to_exempt():
    key = 'x-org-scope-exempt'
    assert org_scope_error('o', 'order', {key: 'Shared on purpose.'}, False, _TABLES) is None
    assert 'non-empty' in org_scope_error('o', 'order', {key: ' '}, False, _TABLES)
    assert 'no effect' in org_scope_error('o', 'order', {key: 'Shared.'}, True, _TABLES)
    assert 'no effect' in org_scope_error('t', 'tag', {key: 'Shared.'}, False, _TABLES)


_FIXTURE = Path(__file__).parent / 'fixtures' / 'proxy_stub_gate'


def _generate_with_undeclared_organization_column(tmp_path: Path, exempt: bool) -> Path:
    """proxy_stub_gate, whose `widget` table gets an organization_id column json_schema.yaml does not declare."""
    prisma = tmp_path / 'prisma' / 'schema.prisma'
    prisma.parent.mkdir()
    text = (_FIXTURE / 'schema.prisma').read_text()
    assert text.count('model widget {\n') == 1
    prisma.write_text(text.replace('model widget {\n', 'model widget {\n  organization_id String?\n  @@index([organization_id])\n'))
    user_schema = tmp_path / 'user_schema.yaml'
    text = (_FIXTURE / 'json_schema.yaml').read_text()
    if exempt:
        for name in ('widget', 'widget_proxy'):
            text = text.replace(f'  {name}:\n', f'  {name}:\n    x-org-scope-exempt: Shared on purpose.\n')
    user_schema.write_text(text)
    out = tmp_path / 'generated.yaml'
    build_user_schema(user_schema, prisma, out)
    generate(str(out), str(tmp_path))
    return tmp_path


def test_generation_stops_and_names_every_unscoped_entity(tmp_path, capsys):
    with pytest.raises(SystemExit) as stopped:
        _generate_with_undeclared_organization_column(tmp_path, exempt=False)
    assert stopped.value.code == 1
    err = capsys.readouterr().err
    assert "'widget':" in err and "'widget_proxy':" in err
    assert not (tmp_path / 'lib' / 'widget' / 'checked.ts').exists()


def test_generation_accepts_a_stated_exemption(tmp_path):
    out = _generate_with_undeclared_organization_column(tmp_path, exempt=True)
    assert "orgScope: 'none'" in (out / 'lib' / 'widget' / 'checked.ts').read_text()


def test_the_test_helper_gives_a_hidden_required_foreign_key_a_real_row():
    schema = _schema()
    ctx = helper_context('order_status', [], schema, 'order', 'order_status', {'fields': ['status']})
    hidden = {f['prop_name']: f['prisma_val'] for f in ctx['extra_prisma_fields']}
    assert hidden['organization_id'] == 'deps.organization.id'
    assert ctx['needs_deps_in_populate'] is True
