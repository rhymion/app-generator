"""Top page configuration (`x-home`, Issue #1517): validation, entity eligibility, the catalog,
the cache tags a write invalidates, and the generated home modules."""

from pathlib import Path

import pytest
from jinja2 import Environment, FileSystemLoader

import home_config as hc
from generators import home_tags_for_write, page_list_context
from helpers.naming import to_camel_case, to_pascal_case
from validate import SchemaValidationError

TEMPLATES_DIR = Path(__file__).resolve().parent.parent / 'templates'


def _env() -> Environment:
    env = Environment(
        loader=FileSystemLoader(str(TEMPLATES_DIR)),
        trim_blocks=True,
        lstrip_blocks=True,
        keep_trailing_newline=True,
    )
    env.filters['pascal_case'] = to_pascal_case
    env.filters['camel_case'] = to_camel_case
    return env


# ---------------------------------------------------------------------------
# resolve_home_sections
# ---------------------------------------------------------------------------

def test_absent_x_home_shows_every_section_with_defaults():
    sections = hc.resolve_home_sections({})
    assert [s['type'] for s in sections] == list(hc.SECTION_TYPES)
    by_type = {s['type']: s for s in sections}
    assert by_type['profile'] == {'type': 'profile', 'limit': None, 'days': None, 'entities': None}
    assert by_type['assigned'] == {'type': 'assigned', 'limit': 10, 'days': None, 'entities': None}
    assert by_type['recent']['days'] == 14
    assert by_type['my_decisions']['days'] == 14
    assert by_type['approval_inbox']['days'] is None


def test_declared_order_limits_days_and_entities_are_kept():
    sections = hc.resolve_home_sections({'x-home': {'sections': [
        {'type': 'recent', 'limit': 5, 'days': 30, 'entities': ['ticket']},
        {'type': 'profile'},
    ]}})
    assert sections == [
        {'type': 'recent', 'limit': 5, 'days': 30, 'entities': ['ticket']},
        {'type': 'profile', 'limit': None, 'days': None, 'entities': None},
    ]


def test_empty_sections_list_shows_nothing():
    assert hc.resolve_home_sections({'x-home': {'sections': []}}) == []


@pytest.mark.parametrize('block, message', [
    ('not a mapping', 'must be a mapping'),
    ({'sections': 'profile'}, 'must be a list'),
    ({'sections': [], 'title': 'x'}, "unknown key(s) ['title']"),
    ({'sections': ['profile']}, 'must be a mapping with a `type`'),
    ({'sections': [{'type': 'news'}]}, "unknown type 'news'"),
    ({'sections': [{'type': 'recent'}, {'type': 'recent'}]}, 'declared more than once'),
    ({'sections': [{'type': 'profile', 'limit': 3}]}, "unknown key(s) ['limit']"),
    ({'sections': [{'type': 'assigned', 'days': 3}]}, "unknown key(s) ['days']"),
    ({'sections': [{'type': 'assigned', 'limit': 0}]}, 'limit must be an integer from 1 to 50'),
    ({'sections': [{'type': 'assigned', 'limit': 51}]}, 'limit must be an integer from 1 to 50'),
    ({'sections': [{'type': 'assigned', 'limit': True}]}, 'limit must be an integer from 1 to 50'),
    ({'sections': [{'type': 'recent', 'days': 366}]}, 'days must be an integer from 1 to 365'),
    ({'sections': [{'type': 'recent', 'entities': []}]}, 'non-empty list of entity names'),
    ({'sections': [{'type': 'recent', 'entities': ['a', 'a']}]}, 'more than once'),
])
def test_invalid_declarations_fail_generation(block, message):
    with pytest.raises(SchemaValidationError) as exc:
        hc.resolve_home_sections({'x-home': block})
    assert message in str(exc.value)


def test_every_problem_is_reported_at_once():
    with pytest.raises(SchemaValidationError) as exc:
        hc.resolve_home_sections({'x-home': {'sections': [
            {'type': 'assigned', 'limit': 0},
            {'type': 'recent', 'days': 0},
        ]}})
    assert 'limit must be' in str(exc.value)
    assert 'days must be' in str(exc.value)


# ---------------------------------------------------------------------------
# eligibility and catalog
# ---------------------------------------------------------------------------

def test_entity_without_list_or_view_page_is_never_eligible():
    ctx = {'can_view': True, 'has_assignee_id': True}
    assert hc.eligible_section_types(ctx, has_list_page=False, approvable=True) == set()
    assert hc.eligible_section_types({**ctx, 'can_view': False}, has_list_page=True, approvable=True) == set()


def test_eligibility_follows_columns_and_bridge():
    base = {'can_view': True}
    assert hc.eligible_section_types(base, has_list_page=True, approvable=False) == {'recent'}
    assert hc.eligible_section_types({**base, 'has_assignee_id': True}, has_list_page=True, approvable=False) \
        == {'recent', 'assigned'}
    assert hc.eligible_section_types(base, has_list_page=True, approvable=True) \
        == {'recent', 'approval_inbox', 'my_submissions', 'my_decisions'}


def test_self_only_entity_is_left_out_of_recent():
    ctx = {'can_view': True, 'is_self_only': True}
    assert hc.eligible_section_types(ctx, has_list_page=True, approvable=False) == set()


def test_catalog_lists_every_eligible_entity_in_schema_order_unless_narrowed():
    eligibility = {'ticket': {'recent', 'assigned'}, 'note': {'recent'}, 'order': {'recent', 'approval_inbox'}}
    sections = hc.resolve_home_sections({'x-home': {'sections': [
        {'type': 'profile'},
        {'type': 'recent'},
        {'type': 'assigned'},
        {'type': 'approval_inbox', 'entities': ['order']},
    ]}})
    catalog = {s['type']: s['entities'] for s in hc.build_home_catalog(sections, eligibility)}
    assert catalog == {
        'profile': [],
        'recent': ['ticket', 'note', 'order'],
        'assigned': ['ticket'],
        'approval_inbox': ['order'],
    }


def test_catalog_keeps_the_declared_entity_order():
    eligibility = {'a': {'recent'}, 'b': {'recent'}}
    sections = hc.resolve_home_sections({'x-home': {'sections': [{'type': 'recent', 'entities': ['b', 'a']}]}})
    assert hc.build_home_catalog(sections, eligibility)[0]['entities'] == ['b', 'a']


def test_naming_an_entity_the_section_cannot_show_fails_generation():
    eligibility = {'ticket': {'recent'}}
    sections = hc.resolve_home_sections({'x-home': {'sections': [{'type': 'assigned', 'entities': ['ticket']}]}})
    with pytest.raises(SchemaValidationError) as exc:
        hc.build_home_catalog(sections, eligibility)
    assert "['ticket'] cannot appear" in str(exc.value)
    assert 'assignee_id' in str(exc.value)


def test_approvable_bridge_detection():
    bridge = {'approvable_id': {'x-relationship': {'type': 'one-to-one_bridge', 'target': 'approvable'}}}
    selector = {'approvable_id': {'x-relationship': {'type': 'one-to-one', 'target': 'approvable'}}}
    assert hc.has_approvable_bridge(bridge)
    assert not hc.has_approvable_bridge(selector)
    assert not hc.has_approvable_bridge({})


# ---------------------------------------------------------------------------
# cache tags of a write (stage 3)
# ---------------------------------------------------------------------------

def test_write_tags_name_the_model():
    assert home_tags_for_write('ticket', {'properties': {}}, False) == ['home:model:ticket']


def test_write_to_an_approvable_entity_also_invalidates_the_approval_sections():
    raw = {'properties': {'approvable_id': {'x-relationship': {'type': 'one-to-one_bridge', 'target': 'approvable'}}}}
    assert home_tags_for_write('order', raw, False) == ['home:model:order', 'home:approval']


@pytest.mark.parametrize('model, permission_cache', [('role', True), ('permission', True), ('user', True),
                                                     ('organization', False)])
def test_authorization_writes_invalidate_every_section(model, permission_cache):
    assert 'home:authz' in home_tags_for_write(model, {}, permission_cache)


def test_service_template_invalidates_after_each_write():
    template = (TEMPLATES_DIR / 'service.ts.jinja2').read_text(encoding='utf-8')
    # add, update and both delete variants.
    assert template.count('await afterCommit(() => invalidateHomeTags({{ home_invalidate_tags | default([\'home:model:\' ~ model]) | tojson }}));') == 4


# ---------------------------------------------------------------------------
# generated modules
# ---------------------------------------------------------------------------

def test_catalog_template_renders_sections():
    out = _env().get_template('home_catalog.ts.jinja2').render(sections=[
        {'type': 'profile', 'limit': None, 'days': None, 'entities': []},
        {'type': 'recent', 'limit': 10, 'days': 14, 'entities': ['ticket']},
    ])
    assert out.startswith('// AUTO-GENERATED')
    assert "{ type: 'profile', limit: null, days: null, entities: [] }," in out
    assert "{ type: 'recent', limit: 10, days: 14, entities: [\"ticket\"] }," in out


def test_registries_render_with_no_entities():
    env = _env()
    assert 'HOME_SOURCES: Record<string, HomeSource> = {\n};' in env.get_template('home_sources.ts.jinja2').render(entities=[])
    assert 'HOME_LISTS: Record<string, HomeListRenderer> = {\n};' in env.get_template('home_lists.tsx.jinja2').render(entities=[])


def test_internal_module_has_no_directive_and_the_action_takes_the_user_from_the_session():
    env = _env()
    ctx = {'parent': 'ticket', 'parent_pascal': 'Ticket'}
    internal = env.get_template('home_internal.ts.jinja2').render(**ctx)
    action = env.get_template('home_actions.ts.jinja2').render(**ctx)
    assert "'use server'" not in internal
    assert 'export async function getTicketHomePage(\n  userId: string,' in internal
    assert "get{}Page(opts, permissions, userId, home.scope)".format('Ticket') in internal
    assert action.startswith("'use server';")
    assert 'export async function fetchTicketHomePage(section: string, opts: PageOpts)' in action
    assert 'const userId = await getSessionUserIdOrThrow();' in action
    # The period comes from the user's own saved settings, read on the server (never from the client).
    assert "const { days } = await readSectionSettings(userId, section);" in action
    assert 'getTicketHomePage(userId, section, opts, { days: days ?? undefined })' in action


def test_sources_map_each_entity_to_its_model_for_the_cache_tags():
    out = _env().get_template('home_sources.ts.jinja2').render(
        entities=[{'parent': 'setting', 'pascal': 'Setting', 'model': 'user'}],
    )
    assert "'setting': getSettingHomePage," in out
    assert "HOME_ENTITY_MODELS: Record<string, string> = {\n  'setting': 'user',\n};" in out


def _list_ctx(**overrides) -> dict:
    ctx = {
        'parent': 'ticket',
        'parent_pascal': 'Ticket',
        'parent_camel': 'ticket',
        'model_def': {'properties': {'id': {'type': 'string'}, 'name': {'type': 'string'}}},
        'gen_cfg': {},
        'xdisplay_table': [{'name': {'primary': True, 'width': 150}}],
        'has_chart': False,
        'parent_rels_raw': [],
        'selector_oto_rels': [],
        'can_delete': True,
        'can_invalidate': True,
        'can_update': True,
        'entity_custom_components': [],
        **overrides,
    }
    return {**ctx, **page_list_context(ctx)}


def test_home_list_is_read_only_apart_from_the_edit_link():
    out = _env().get_template('home_list.tsx.jinja2').render(**_list_ctx())
    assert 'allowCreate={false}' in out
    assert 'selectable={false}' in out
    assert 'allowEdit={ true }' in out
    assert 'removeAction' not in out
    assert 'invalidateAction' not in out
    assert "from '@/lib/ticket/actions'" not in out
    assert 'fetchTicketHomePage(section, opts)' in out
    assert 'primaryField="name"' in out


def test_home_list_hides_the_edit_link_when_the_entity_has_no_edit_page():
    out = _env().get_template('home_list.tsx.jinja2').render(**_list_ctx(can_update=False))
    assert 'allowEdit={ false }' in out


def test_home_list_shows_the_list_page_columns():
    ctx = _list_ctx()
    out = _env().get_template('home_list.tsx.jinja2').render(**ctx)
    assert ctx['display_fields_code'] in out
