"""
The headings of the Expo app's entity screens (Issue #1616).

Runs the real build_user_schema.py -> generate.py pipeline on tests/fixtures/mobile_entity_gate.

Run:
    cd code_generator && python3 -m pytest tests/test_mobile_home.py -v
"""
import shutil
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
