"""
What `eas build` uploads (Issue #1604): the generated repository-root .easignore.

The rules are checked with `git check-ignore --no-index` in a temporary repository whose .gitignore is the
generated .easignore, so a later .gitignore rule that drops a file the mobile app needs fails here.
"""
import subprocess
from pathlib import Path

import pytest

import cleanup
import mobile_release

from test_mobile_release_settings import FULL, _build

REPO_ROOT = Path(__file__).resolve().parents[2]


def _ignored(tmp_path: Path, easignore: str, paths: list[str]) -> set[str]:
    repo = tmp_path / 'upload'
    repo.mkdir()
    subprocess.run(['git', 'init', '-q', str(repo)], check=True)
    (repo / '.gitignore').write_text(easignore, encoding='utf-8')
    for path in paths:
        (repo / path).parent.mkdir(parents=True, exist_ok=True)
        (repo / path).write_text('x')
    result = subprocess.run(
        ['git', '-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '--stdin'],
        cwd=repo, input='\n'.join(paths), capture_output=True, text=True, check=False,
    )
    assert result.returncode in (0, 1), result.stderr
    return set(result.stdout.split('\n')) - {''}


@pytest.fixture(scope='module')
def out(tmp_path_factory):
    return _build(tmp_path_factory.mktemp('easignore'), FULL)


def test_every_generated_file_of_the_app_is_uploaded(out, tmp_path):
    files = [p.relative_to(out).as_posix() for p in (out / 'mobile').rglob('*') if p.is_file()]
    # Maestro flows and the test runner do not go into the app.
    files = [f for f in files if not f.startswith('mobile/e2e/')]
    assert 'mobile/app.json' in files and 'mobile/assets/icon.png' in files
    assert _ignored(tmp_path, (out / '.easignore').read_text(), files) == set()


def test_hand_written_files_of_the_app_are_uploaded(out, tmp_path):
    needed = [
        'mobile/components/user/custom/MfaToggle.tsx',
        'mobile/components/dashboard/custom/DashboardView.tsx',
        'mobile/components/order/custom/fields/Amount.tsx',
        'mobile/components/memory/List.tsx',  # `memory/` and `custom/` are ignored elsewhere, and are possible entity names
        'mobile/lib/custom/mobile_client.ts',
        'mobile/metro.config.js',
        'mobile/google-services.json',
    ]
    assert _ignored(tmp_path, (out / '.easignore').read_text(), needed) == set()


def test_secrets_and_build_output_are_not_uploaded(out, tmp_path):
    unwanted = [
        '.env.production.local', '.env.test.local', '.env.local',
        'mobile/.env', 'mobile/.env.local', 'mobile/.env.production.local', 'mobile/components/user/.env.local',
        'mobile/AuthKey_ABC.p8', 'mobile/dist.p12', 'mobile/release.jks', 'mobile/debug.keystore',
        'mobile/key.pem', 'mobile/credentials.json', 'mobile/app.mobileprovision',
        'node_modules/next/package.json', 'mobile/node_modules/expo/package.json',
        'mobile/android/app/build.gradle', 'mobile/ios/Podfile', 'mobile/.expo/settings.json',
    ]
    assert _ignored(tmp_path, (out / '.easignore').read_text(), unwanted) == set(unwanted)


def test_the_app_adds_its_own_lines(tmp_path):
    root = tmp_path / 'app'
    root.mkdir()
    shared = ['lib/pricing/rules.ts']
    before = mobile_release.build_easignore((REPO_ROOT / '.gitignore').read_text())
    (tmp_path / 'a').mkdir()
    assert _ignored(tmp_path / 'a', before, shared) == set(shared)
    (root / '.easignore.consumer').write_text('!/lib/pricing/*\n')
    out = _build(root, {'enabled': True})
    (tmp_path / 'b').mkdir()
    assert _ignored(tmp_path / 'b', (out / '.easignore').read_text(), shared) == set()


def test_the_file_follows_the_mobile_switch_and_a_hand_written_one_is_kept(tmp_path, capsys, monkeypatch):
    out = _build(tmp_path, {'enabled': True})
    easignore = out / '.easignore'
    assert easignore.read_text().startswith(mobile_release.EASIGNORE_MARKER)
    _build(out, {'enabled': False})
    assert not easignore.exists()

    easignore.write_text('mine\n')
    capsys.readouterr()
    _build(out, {'enabled': True})
    assert easignore.read_text() == 'mine\n'
    assert '.easignore was written by hand and is kept' in capsys.readouterr().err
    _build(out, {'enabled': False})
    assert easignore.read_text() == 'mine\n'

    easignore.unlink()
    _build(out, {'enabled': True})
    monkeypatch.setattr(cleanup, '_MANIFEST_FRESH_THRESHOLD_S', 0)
    cleanup._clean_from_manifest(out)
    assert not easignore.exists()


def test_neither_file_is_tracked():
    rules = (REPO_ROOT / '.gitignore').read_text().splitlines()
    assert '/.easignore' in rules and '/.easignore.consumer' in rules
