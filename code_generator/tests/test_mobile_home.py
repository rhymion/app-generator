"""
The Expo app's home screen, its footer tab and the headings of the entity screens (Issues #1616, #1617).

Runs the real build_user_schema.py -> generate.py pipeline on tests/fixtures/mobile_entity_gate, and the two
pure modules (lib/message-format.ts, lib/nav-tree.ts) through Node with the types stripped.

Run:
    cd code_generator && python3 -m pytest tests/test_mobile_home.py -v
"""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from build_user_schema import build_user_schema
from generate import generate

FIXTURE = Path(__file__).resolve().parent / 'fixtures' / 'mobile_entity_gate'
REPO = Path(__file__).resolve().parents[2]


@pytest.fixture(scope='module')
def out(tmp_path_factory):
    root = tmp_path_factory.mktemp('mobile_home')
    (root / 'prisma').mkdir()
    shutil.copy(FIXTURE / 'schema.prisma', root / 'prisma' / 'schema.prisma')
    shutil.copytree(REPO / 'messages', root / 'messages')
    intermediate = root / 'generated_json_schema.yaml'
    build_user_schema(FIXTURE / 'json_schema.yaml', FIXTURE / 'schema.prisma', intermediate)
    generate(str(intermediate), str(root))
    return root


def _read(out: Path, rel: str) -> str:
    return (out / 'mobile' / rel).read_text()


def _node(module: Path, body: str):
    result = subprocess.run(
        ['node', '--input-type=module', '-e', f'const m = await import({json.dumps(module.as_uri())});\n{body}'],
        capture_output=True, text=True, check=False,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


# --- home screen ---------------------------------------------------------------------------

def test_home_screen_reads_the_route_and_takes_its_text_from_the_home_messages(out):
    src = _read(out, 'app/(app)/index.tsx')
    assert "'/api/mobile/home'" in src
    assert 'Choose a section' not in src
    home = json.loads((out / 'messages' / 'en.json').read_text())['Home']
    used = set(re.findall(r"'Home\.(\w+)'", src))
    assert used and used <= set(home)
    for section in ('Profile', 'ApprovalInbox', 'Assigned', 'MySubmissions', 'MyDecisions', 'Recent'):
        assert f'section{section}' in used
    assert '"Home": {' in _read(out, 'lib/messages.ts')


def test_every_entity_the_home_sections_list_is_named(out):
    catalog = (out / 'lib' / 'home' / 'catalog.ts').read_text()
    listed = {name for names in re.findall(r'entities: (\[.*?\])', catalog) for name in json.loads(names)}
    labels = json.loads(re.search(r'LABEL_KEYS: Record<string, string> = (\{.*?\});', _read(out, 'app/(app)/index.tsx'), re.S)[1])
    assert listed and set(labels) == listed


def test_the_registry_hands_the_list_columns_to_the_home_screen(out):
    registry = _read(out, 'lib/entity-registry.ts')
    assert 'columns: { fields: MOBILE_NOTE_QUERY_FIELDS, keys: MOBILE_NOTE_LIST_KEYS }' in registry


# --- footer --------------------------------------------------------------------------------

def test_the_home_tab_comes_first_and_follows_the_language(out):
    nav = _read(out, 'lib/nav.ts')
    tab = json.loads(re.search(r'HOME_TAB: FixedTab = (\{.*?\n\});', nav, re.S)[1])
    assert tab['key'] == 'home'
    assert tab['labels'] == {'en': 'Home', 'ja': 'ホーム'}
    assert '[HOME_TAB, ...tabs,' in _read(out, 'components/FooterBar.tsx')


def test_the_active_tab_is_read_from_the_path(out):
    tabs = [
        {'kind': 'link', 'key': '/note', 'entity': 'note'},
        {'kind': 'group', 'key': 'ops', 'slug': 'ops', 'children': [
            {'kind': 'group', 'key': 'sub', 'slug': 'sub', 'children': [{'kind': 'link', 'key': '/task', 'entity': 'task'}]},
        ]},
    ]
    paths = ['/', '/search', '/entity/note', '/entity/task/t1/edit', '/section/sub', '/entity/unknown', '/login']
    keys = _node(out / 'mobile' / 'lib' / 'nav-tree.ts',
                 f'console.log(JSON.stringify({json.dumps(paths)}.map((p) => m.activeTabKey({json.dumps(tabs)}, p))));')
    assert keys == ['home', 'search', '/note', 'ops', 'ops', None, None]


# --- messages ------------------------------------------------------------------------------

@pytest.mark.parametrize('template, values, expected', [
    ('Edit {entity}', {'entity': 'Role'}, 'Edit Role'),
    ('{a} and {b}', {'a': 'x'}, 'x and {b}'),
    ('{count, plural, one {# {entity} record} other {# {entity} records}} left', {'count': 1, 'entity': 'Role'}, '1 Role record left'),
    ('{count, plural, one {# {entity} record} other {# {entity} records}} left', {'count': 2, 'entity': 'Role'}, '2 Role records left'),
    ('{count, plural, =0 {none} other {#}}', {'count': 0}, 'none'),
    ('{count, plural, one {#} other {#}}', {}, '{count, plural, one {#} other {#}}'),
    ('unclosed {name', {'name': 'x'}, 'unclosed {name'),
])
def test_messages_are_filled_in(out, template, values, expected):
    text = _node(out / 'mobile' / 'lib' / 'message-format.ts',
                 f"console.log(JSON.stringify(m.formatMessage({json.dumps(template)}, {json.dumps(values)}, 'en')));")
    assert text == expected


# --- headings ------------------------------------------------------------------------------

def test_detail_and_form_screens_are_headed_with_the_entity_name(out):
    name = 'tl("EntityLabel.mobileNote", "Mobile Note")'
    view = _read(out, 'components/mobile_note/FormView.tsx')
    form = _read(out, 'components/mobile_note/FormUpsert.tsx')
    assert f'const entityTitle = {name};' in view
    assert 'accessibilityRole="header" testID="view-title">{entityTitle}<' in view
    assert 'accessibilityRole="header" testID="form-title"' in form
    assert f"t(isEdit ? 'Common.editEntity' : 'Common.addEntity', {{ entity: {name} }})" in form
    assert "testID=\"view-title\">{tl('EntityLabel.auditLog', 'Audit Log')}" in _read(out, 'components/audit_log/View.tsx')
