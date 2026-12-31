"""
The mobile app takes its name and icon from the Web app's variables (Issue #1600).

generate-code reads NEXT_PUBLIC_APP_TITLE and NEXT_PUBLIC_APP_ICON and writes them into mobile/app.json and
mobile/assets/icon.png, because EAS Build has neither the variables nor the gitignored env files.
"""
import json
from pathlib import Path

import pytest

import mobile_release

from test_mobile_release_settings import FULL, ICON_BYTES, _build

PNG = b'\x89PNG\r\n\x1a\nweb'


@pytest.fixture(autouse=True)
def _no_ambient_branding(monkeypatch):
    monkeypatch.delenv('NEXT_PUBLIC_APP_TITLE', raising=False)
    monkeypatch.delenv('NEXT_PUBLIC_APP_ICON', raising=False)


def _public(root: Path, name: str, content: bytes) -> None:
    path = root / 'public' / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


def _app_json(out: Path) -> dict:
    return json.loads((out / 'mobile' / 'app.json').read_text(encoding='utf-8'))['expo']


# --- where the values come from ----------------------------------------------------------------------------

@pytest.mark.parametrize('line, value', [
    ('NEXT_PUBLIC_APP_TITLE=Orders', 'Orders'),
    ('NEXT_PUBLIC_APP_TITLE="Order desk 受注"', 'Order desk 受注'),
    ("export NEXT_PUBLIC_APP_TITLE='Order #1'", 'Order #1'),
    ('NEXT_PUBLIC_APP_TITLE="Order #1" # shown in the tab', 'Order #1'),
    ('NEXT_PUBLIC_APP_TITLE=Orders # shown in the tab', 'Orders'),
    ('NEXT_PUBLIC_APP_TITLE=Old\nNEXT_PUBLIC_APP_TITLE=New', 'New'),
    ('NEXT_PUBLIC_APP_TITLE=""', ''),
    ('NEXT_PUBLIC_APP_TITLE=   # none', ''),
    ('# NEXT_PUBLIC_APP_TITLE=Orders', ''),
    ('MY_NEXT_PUBLIC_APP_TITLE=Orders', ''),
])
def test_title_is_read_from_an_env_file(tmp_path, line, value):
    (tmp_path / '.env').write_text(f'SECRET=x\n{line}\nOTHER=y\n', encoding='utf-8')
    assert mobile_release.read_branding(tmp_path, {}) == {'title': value, 'icon': ''}


def test_environment_then_production_files_in_the_order_of_next_js(tmp_path):
    names = ('.env', '.env.production', '.env.local', '.env.production.local')
    for name in names:
        (tmp_path / name).write_text(f'NEXT_PUBLIC_APP_TITLE={name}\n')
        assert mobile_release.read_branding(tmp_path, {})['title'] == name
    assert mobile_release.read_branding(tmp_path, {'NEXT_PUBLIC_APP_TITLE': 'shell'})['title'] == 'shell'
    # A blank value counts as unset.
    (tmp_path / '.env.production.local').write_text('NEXT_PUBLIC_APP_TITLE=\n')
    assert mobile_release.read_branding(tmp_path, {'NEXT_PUBLIC_APP_TITLE': ' '})['title'] == '.env.local'


# --- the icon ----------------------------------------------------------------------------------------------

def test_png_is_copied_with_or_without_the_leading_slash(tmp_path):
    _public(tmp_path, 'icon.png', PNG)
    for value in ('/icon.png', 'icon.png'):
        assert mobile_release.branding_icon(tmp_path, value) == (PNG, None)


def test_svg_is_rendered(tmp_path):
    _public(tmp_path, 'icon.svg', b'<svg/>')
    calls = []

    def render(source: Path) -> bytes:
        calls.append(source.name)
        return PNG

    assert mobile_release.branding_icon(tmp_path, '/icon.svg', render) == (PNG, None)
    assert calls == ['icon.svg']


@pytest.mark.parametrize('value, reason', [
    ('/missing.png', 'does not exist'),
    ('/../secret.png', 'does not exist'),
    ('/favicon.ico', 'cannot be a mobile icon'),
    ('/broken.svg', 'could not be converted to PNG: no renderer'),
])
def test_an_unusable_icon_gives_a_reason(tmp_path, value, reason):
    for name in ('favicon.ico', 'broken.svg'):
        _public(tmp_path, name, b'x')
    (tmp_path / 'secret.png').write_bytes(b'x')

    def render(_source: Path) -> bytes:
        raise ValueError('no renderer')

    content, problem = mobile_release.branding_icon(tmp_path, value, render)
    assert content is None and reason in problem


# --- generation --------------------------------------------------------------------------------------------

def test_name_and_icon_of_the_web_app_reach_the_generated_files(tmp_path):
    (tmp_path / '.env.production.local').write_text(
        'NEXT_PUBLIC_APP_TITLE="Order desk 受注"\nNEXT_PUBLIC_APP_ICON=/icon.png\nAUTH_SECRET=never-copied\n', encoding='utf-8')
    _public(tmp_path, 'icon.png', PNG)
    out = _build(tmp_path, {'enabled': True})
    expo = _app_json(out)
    assert expo['name'] == 'Order desk 受注'
    assert expo['icon'] == './assets/icon.png'
    # The slug names the app on expo.dev and is its URL scheme: it does not follow the title.
    assert expo['slug'] == expo['scheme'] == 'generated-app'
    assert (out / 'mobile' / 'assets' / 'icon.png').read_bytes() == PNG
    for path in (out / 'mobile').rglob('*'):
        assert not path.is_file() or b'never-copied' not in path.read_bytes()

    # Taking the variables away brings the defaults back.
    (tmp_path / '.env.production.local').unlink()
    _build(tmp_path, {'enabled': True})
    assert _app_json(out)['name'] == 'Generated App'
    assert 'icon' not in _app_json(out)
    assert not (out / 'mobile' / 'assets' / 'icon.png').exists()


def test_the_icon_of_the_schema_wins(tmp_path, monkeypatch):
    monkeypatch.setenv('NEXT_PUBLIC_APP_ICON', '/icon.png')
    _public(tmp_path, 'icon.png', PNG)
    out = _build(tmp_path, FULL)
    assert (out / 'mobile' / 'assets' / 'icon.png').read_bytes() == ICON_BYTES


def test_an_unusable_icon_is_a_warning(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv('NEXT_PUBLIC_APP_ICON', '/missing.png')
    out = _build(tmp_path, {'enabled': True})
    assert 'icon' not in _app_json(out)
    assert 'WARNING: the mobile app keeps the default icon' in capsys.readouterr().err
