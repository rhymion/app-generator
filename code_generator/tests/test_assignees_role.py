"""Issue #1521: the Assignee role also applies to the members of a to-many
`assignees` relation to user (implicit many-to-many, or one-to-many with the
foreign key on user), next to the single `assignee_id` column.

Covers the relation resolver (assignee_scope.py), its validation, and every
generated place that decides an Assignee grant: the record-context select, the
detail row, the list/read scope, the bulk route, the Server Action delete, the
global search SQL, the dashboard scope facts and the FK reachability loads.
"""
from pathlib import Path

import pytest
from jinja2 import Environment, FileSystemLoader

from assignee_scope import (
    ASSIGNEES_ID_SELECT, AssigneesShapeError, assignees_errors, has_assignees,
    resolve_assignees_relation,
)
from build_context import build_context, set_prisma_models
from schema_deriver import parse_prisma_schema
from validate import SchemaValidationError, validate_assignees_relations

TEMPLATES_DIR = Path(__file__).resolve().parents[1] / 'templates'

_M2M = '''
model thing {
  id         String @id
  name       String
  creator_id String?
  assignees  user[] @relation("ThingAssignees")
}
model user {
  id     String  @id
  name   String
  things thing[] @relation("ThingAssignees")
}
'''

_O2M = '''
model thing {
  id         String @id
  name       String
  creator_id String?
  assignees  user[] @relation("ThingAssignees")
}
model user {
  id             String  @id
  team_thing_id  String?
  team_thing     thing?  @relation("ThingAssignees", fields: [team_thing_id], references: [id])
}
'''


def _models(tmp_path: Path, text: str) -> dict:
    p = tmp_path / 'schema.prisma'
    p.write_text(text)
    return parse_prisma_schema(p)


# --- resolver -----------------------------------------------------------------

def test_implicit_many_to_many_names_join_table_and_columns(tmp_path):
    rel = resolve_assignees_relation('thing', _models(tmp_path, _M2M))
    assert rel.kind == 'many-to-many'
    assert rel.join_table == '_ThingAssignees'
    # Prisma puts the id of the model whose name sorts first in column "A".
    assert (rel.owner_column, rel.user_column) == ('A', 'B')
    assert rel.sql_membership('"thing".id') == (
        '"thing".id IN (SELECT "A" FROM "_ThingAssignees" WHERE "B" = ${ userId })'
    )


def test_join_columns_follow_model_name_order(tmp_path):
    text = _M2M.replace('model thing', 'model zone').replace('thing[]', 'zone[]').replace('things ', 'zones ')
    rel = resolve_assignees_relation('zone', _models(tmp_path, text))
    assert (rel.owner_column, rel.user_column) == ('B', 'A')


def test_unnamed_implicit_relation_uses_prisma_default_table_name(tmp_path):
    text = _M2M.replace(' @relation("ThingAssignees")', '')
    rel = resolve_assignees_relation('thing', _models(tmp_path, text))
    assert rel.join_table == '_thingTouser'


def test_one_to_many_reads_the_foreign_key_on_user(tmp_path):
    rel = resolve_assignees_relation('thing', _models(tmp_path, _O2M))
    assert rel.kind == 'one-to-many'
    assert rel.user_fk == 'team_thing_id'
    assert rel.sql_membership('parent.id') == (
        'parent.id IN (SELECT _au."team_thing_id" FROM "user" _au WHERE _au.id = ${ userId })'
    )


def test_model_without_assignees_has_none(tmp_path):
    models = _models(tmp_path, _M2M.replace('  assignees  user[] @relation("ThingAssignees")\n', '')
                     .replace('  things thing[] @relation("ThingAssignees")\n', ''))
    assert resolve_assignees_relation('thing', models) is None
    assert not has_assignees('thing', models)
    assert assignees_errors(models) == []


@pytest.mark.parametrize('text, message', [
    (_M2M.replace('assignees  user[]', 'assignees  user?').replace('things thing[]', 'things thing?'),
     'must be a list relation'),
    ('model thing {\n  id String @id\n  assignees member[]\n}\nmodel member {\n  id String @id\n'
     '  thing_id String\n  thing thing @relation(fields: [thing_id], references: [id])\n}\n',
     'must be a list relation'),
    (_M2M.replace('  things thing[] @relation("ThingAssignees")\n', ''), 'expected exactly one field'),
])
def test_unusable_assignees_shape_is_an_error(tmp_path, text, message):
    models = _models(tmp_path, text)
    with pytest.raises(AssigneesShapeError, match=message):
        resolve_assignees_relation('thing', models)
    errors = assignees_errors(models)
    assert len(errors) == 1 and message in errors[0]


def test_validate_assignees_relations_fails_generation(tmp_path):
    p = tmp_path / 'schema.prisma'
    p.write_text(_M2M.replace('  things thing[] @relation("ThingAssignees")\n', ''))
    with pytest.raises(SchemaValidationError, match='assignees validation failed'):
        validate_assignees_relations(p)
    p.write_text(_M2M)
    validate_assignees_relations(p)


# --- generated code -------------------------------------------------------------

def _env() -> Environment:
    from helpers.naming import to_camel_case, to_pascal_case
    import json
    env = Environment(loader=FileSystemLoader(str(TEMPLATES_DIR)), trim_blocks=True, lstrip_blocks=True)
    env.filters['pascal_case'] = to_pascal_case
    env.filters['camel_case'] = to_camel_case
    env.filters['tojson'] = json.dumps
    return env


def _schema(with_assignee_id: bool = False) -> dict:
    props = {'id': {'type': 'string', 'pattern': '^c[a-z0-9]{24,}$'}, 'name': {'type': 'string'}}
    if with_assignee_id:
        props['assignee_id'] = {
            'type': ['string', 'null'],
            'x-relationship': {'target': 'user', 'type': 'many-to-one', 'labelField': 'name'},
        }
    return {'definitions': {
        'user': {'type': 'object', 'properties': {'id': {'type': 'string'}, 'name': {'type': 'string'}}},
        'thing': {'type': 'object', 'required': ['id', 'name'], 'properties': props},
        'thing_detail': {
            'x-generate': {'list': True, 'view': True, 'new': True, 'edit': True,
                           'delete': True, 'api': True, 'test': False},
            'allOf': [{'$ref': '#/definitions/thing'}],
        },
    }}


def _entity() -> dict:
    return {
        'parent': 'thing', 'model': 'thing', 'definition_key': 'thing_detail', 'children': [],
        'generate_config': {'list': True, 'view': True, 'new': True, 'edit': True,
                            'delete': True, 'api': True, 'test': False, 'fields': None},
    }


@pytest.fixture
def thing_ctx(tmp_path):
    set_prisma_models(_models(tmp_path, _M2M))
    try:
        yield build_context(_entity(), _schema())
    finally:
        set_prisma_models({})


def test_context_selects_assignee_ids_for_every_record_check(thing_ctx):
    assert thing_ctx['has_assignees'] is True
    assert ASSIGNEES_ID_SELECT in thing_ctx['item_context_select']
    # get{Parent}Detail's row is the record of the detail-shaped routes.
    assert ASSIGNEES_ID_SELECT in thing_ctx['include_props_detail']


def test_context_without_assignees_is_unchanged(tmp_path):
    set_prisma_models({})
    try:
        ctx = build_context(_entity(), _schema())
    finally:
        set_prisma_models({})
    assert ctx['has_assignees'] is False
    assert 'assignees' not in ctx['item_context_select']
    assert 'assignees' not in ctx['include_props_detail']


def test_access_where_admits_assignees_members(thing_ctx):
    out = _env().get_template('getters_internal.ts.jinja2').render(**thing_ctx)
    assert "if (perms.assignee?.read && userId) or.push({ assignees: { some: { id: userId } } });" in out
    assert 'assignee_id: userId' not in out


def test_bulk_route_resolves_assignee_through_isRecordAssignee(thing_ctx):
    out = _env().get_template('api_bulk_route.ts.jinja2').render(**thing_ctx)
    assert "import { isRecordAssignee } from '@/lib/authz';" in out
    assert '(richPerms.assignee?.update && isRecordAssignee(existing, actorId))' in out
    assert '(richPerms.assignee?.delete && isRecordAssignee(existing, actorId))' in out
    assert '(existing as any).assignee_id' not in out


def test_bulk_route_without_any_assignee_field_has_no_assignee_branch(tmp_path):
    set_prisma_models({})
    try:
        ctx = build_context(_entity(), _schema())
    finally:
        set_prisma_models({})
    out = _env().get_template('api_bulk_route.ts.jinja2').render(**ctx)
    assert 'isRecordAssignee' not in out
    assert 'richPerms.assignee' not in out


def test_server_action_delete_reads_the_assignee_fields(thing_ctx):
    """The remove action used to select only id/creator_id, so an Assignee
    delete grant could never match; it now selects the record context."""
    from generators import actions_context
    ctx = {**thing_ctx, **actions_context(thing_ctx)}
    out = _env().get_template('actions.ts.jinja2').render(**ctx)
    assert f"select: {thing_ctx['item_context_select']}" in out
    assert '(userPermissions.assignee?.delete && isRecordAssignee(item, userId))' in out
    assert 'isRecordAssignee' in out.split("from '@/lib/authz'")[0].splitlines()[-1]


def test_server_action_delete_with_assignee_id_selects_it(tmp_path):
    set_prisma_models({})
    try:
        ctx = build_context(_entity(), _schema(with_assignee_id=True))
    finally:
        set_prisma_models({})
    from generators import actions_context
    out = _env().get_template('actions.ts.jinja2').render(**{**ctx, **actions_context(ctx)})
    assert 'assignee_id: true' in ctx['item_context_select']
    assert f"select: {ctx['item_context_select']}" in out
    assert '(userPermissions.assignee?.delete && isRecordAssignee(item, userId))' in out


def test_search_sql_tests_membership_through_join_table():
    entity = {
        'entity_type': 'thing', 'model': 'thing', 'text_fields': ['name'], 'snippet_field': 'name',
        'ts_vector_fields_sql': "COALESCE(name, '')",
        'similarity_fields_sql': "similarity(COALESCE(name, ''), ${q})",
        'similarity_where_sql': "similarity(COALESCE(name, ''), ${q}) > 0.3",
        'bigm_where_sql': 'false', 'bigm_similarity_fields_sql': '0',
        'should_filter_by_org': False, 'org_id_field': 'organization_id', 'org_relationship_optional': False,
        'has_assignee_id': False, 'has_assignees': True,
        'assignees_sql': '"thing".id IN (SELECT "A" FROM "_ThingAssignees" WHERE "B" = ${ userId })',
        'parent_assignees_sql': 'parent.id IN (SELECT "A" FROM "_ThingAssignees" WHERE "B" = ${ userId })',
        'is_self_only': False, 'filter_values': {},
        'perms_ts_var': 'thingPerms', 'general_read_ts_var': 'thingGeneralRead',
        'access_clauses_ts_var': 'thingAccessClauses', 'access_where_ts_var': 'thingAccessWhere',
        'or_clauses_ts_var': 'thingOrClauses',
        'no_page_children': [{'child_name': 'thing_note', 'join_on': 'child.thing_id = parent.id',
                              'ts_vector_fields_sql': "COALESCE(child.body, '')", 'snippet_field': 'child.body',
                              'similarity_fields_sql': '0', 'similarity_where_sql': 'false',
                              'bigm_where_sql': 'false', 'bigm_similarity_fields_sql': '0'}],
        'parent_access_clauses_ts_var': 'thingParentAccessClauses',
        'parent_access_where_ts_var': 'thingParentAccessWhere',
        'parent_or_clauses_ts_var': 'thingParentOrClauses',
        'bigm_fields': [], 'trgm_index_fields': [],
    }
    out = _env().get_template('search_helpers.ts.jinja2').render(
        search_entities=[entity], has_org_filtered_search_entity=False)
    assert ('if (thingPerms.permissions.assignee?.read && userId) thingOrClauses.push(Prisma.sql`'
            '"thing".id IN (SELECT "A" FROM "_ThingAssignees" WHERE "B" = ${ userId })`);') in out
    assert ('thingParentOrClauses.push(Prisma.sql`'
            'parent.id IN (SELECT "A" FROM "_ThingAssignees" WHERE "B" = ${ userId })`);') in out


def test_dashboard_scope_records_assignees():
    out = _env().get_template('access_scope.ts.jinja2').render(scopes={'thing': {
        'should_filter_by_org': False, 'org_relationship_optional': False, 'has_assignee_id': False,
        'has_assignees': True, 'is_self_only': False, 'self_only_admin_bypass': False, 'filter_values': {},
    }})
    assert '  has_assignees: boolean;' in out
    assert '    has_assignees: true,' in out


def test_fk_reachability_load_includes_assignee_ids(tmp_path):
    from build_context import _fk_load_query
    set_prisma_models(_models(tmp_path, _M2M))
    try:
        assert _fk_load_query('thing') == '{ where: { id: _id }, include: { assignees: { select: { id: true } } } }'
        assert _fk_load_query('user') == '{ where: { id: _id } }'
    finally:
        set_prisma_models({})


def test_attachment_owner_selects_assignee_ids(tmp_path):
    from generators import build_attachable_owners
    schema = {'definitions': {'__thing': {'properties': {
        'attachable_id': {'x-relationship': {'type': 'one-to-one_bridge', 'target': 'attachable'}},
    }}}}
    set_prisma_models(_models(tmp_path, _M2M))
    try:
        owners = build_attachable_owners(schema)
    finally:
        set_prisma_models({})
    assert owners == [{'name': 'thing', 'has_assignee': False, 'has_assignees': True}]
    out = _env().get_template('attachment_actions.ts.jinja2').render(owners=owners)
    assert 'thing: { select: { id: true, creator_id: true, assignees: { select: { id: true } } } },' in out


# --- notifications (assigned, comments) and the top page --------------------------

def _service_out(ctx: dict, schema: dict) -> str:
    from generators import service_context
    return _env().get_template('service.ts.jinja2').render(**{**ctx, **service_context(ctx, schema)})


def test_service_notifies_members_added_by_create_and_update(thing_ctx):
    out = _service_out(thing_ctx, _schema())
    assert "import { notify } from '@/lib/_notifier';" in out
    # Read in the transaction after the hooks, so a member an after-hook adds is told too.
    after_create = out.index('await afterCreate(tx, created.id);')
    assert out.index('_newAssigneeIds = ((await tx.thing.findUnique(', after_create) > after_create
    after_update = out.index('await afterUpdate(tx, id);')
    assert out.index('_newAssigneeIds = ((await tx.thing.findUnique(', after_update) > after_update
    assert out.index('_prevAssigneeIds = ((await tx.thing.findUnique(') < out.index('await tx.thing.update(')
    # Create: every member but the actor, never on an idempotent replay.
    create_notify = out[out.index('if (!_idempotentReplay) {'):]
    assert 'for (const _assigneeId of _newAssigneeIds) {' in create_notify
    assert "    if (_assigneeId === actorId) continue;" in out
    # Update: only the members the update added.
    assert 'if (_prevAssigneeIds.includes(_assigneeId) || _assigneeId === actorId) continue;' in out
    assert out.count("notify(_assigneeId, 'assigned', {") == 2
    # Nothing about the assignee_id column on an entity that has none.
    assert '_newAssigneeId ' not in out and 'result.assignee_id' not in out


def test_service_with_both_fields_tells_a_user_once(tmp_path):
    set_prisma_models(_models(tmp_path, _M2M))
    try:
        schema = _schema(with_assignee_id=True)
        ctx = build_context(_entity(), schema)
        out = _service_out(ctx, schema)
    finally:
        set_prisma_models({})
    assert 'if (_assigneeId === actorId || _assigneeId === result.assignee_id) continue;' in out
    assert 'if (_assigneeId === _newAssigneeId && _newAssigneeId !== _prevAssigneeId) continue;' in out


def test_service_without_assignees_reads_no_members(tmp_path):
    set_prisma_models({})
    try:
        ctx = build_context(_entity(), _schema())
        out = _service_out(ctx, _schema())
    finally:
        set_prisma_models({})
    assert '_newAssigneeIds' not in out and '_prevAssigneeIds' not in out
    assert "import { notify } from '@/lib/_notifier';" not in out


def test_comment_recipients_include_assignees_members():
    from build_context import _comment_recipient_list
    with_members = '{ id: true, creator_id: true, assignees: { select: { id: true } } }'
    assert _comment_recipient_list(False, with_members) == (
        '[parentRow.creator_id, ...parentRow.assignees.map((a) => a.id)]'
    )
    assert _comment_recipient_list(True, with_members) == (
        '[parentRow.creator_id, parentRow.assignee_id, ...parentRow.assignees.map((a) => a.id)]'
    )
    assert _comment_recipient_list(True, '{ id: true, creator_id: true, assignee_id: true }') == (
        '[parentRow.creator_id, parentRow.assignee_id]'
    )
    assert _comment_recipient_list(False, '{ id: true, creator_id: true }') == '[parentRow.creator_id]'


def test_comment_actions_notify_assignees_members(thing_ctx):
    from build_context import _build_comment_actions_bridge
    code = _build_comment_actions_bridge('thing', 'thing', False, False, thing_ctx['item_context_select'], {})
    assert '[parentRow.creator_id, ...parentRow.assignees.map((a) => a.id)].filter(' in code
    assert ASSIGNEES_ID_SELECT in code


def test_home_assigned_section_takes_an_entity_with_assignees():
    import home_config
    types = home_config.eligible_section_types(
        {'can_view': True, 'has_assignees': True}, has_list_page=True, approvable=False)
    assert home_config.ASSIGNED in types
    types = home_config.eligible_section_types(
        {'can_view': True}, has_list_page=True, approvable=False)
    assert home_config.ASSIGNED not in types
